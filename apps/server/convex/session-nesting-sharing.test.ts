import { describe, expect, test } from "bun:test";
import { TURN_STARTER_PROJECTION_VERSION } from "@codecast/session-contract/turn-projection";
import { makeFakeDb } from "./testDb";
import { checkConversationAccess } from "./privacy";
import { participantStanding } from "./lib/participant-access.rules";
import { grant, lower, request, requests } from "./participants";
import { takeOverSteer } from "./collab";
import { clearParentMessageUuid } from "./sessionHierarchy";

const ALICE = "users_alice" as any;
const BOB = "users_bob" as any;
const TEAM = "teams_one" as any;

function makeCtx(db: any, userId: any) {
  return {
    db,
    auth: {
      getUserIdentity: async () =>
        userId ? { subject: `${userId}|session` } : null,
    },
    scheduler: { runAfter: async () => null },
    runMutation: async () => null,
  };
}

function makeTreeDb(extra: Record<string, any[]> = {}) {
  const now = Date.now();
  return makeFakeDb({
    users: [
      { _id: ALICE, name: "Alice", team_id: TEAM },
      { _id: BOB, name: "Bob", team_id: TEAM },
    ],
    teams: [{ _id: TEAM, name: "One" }],
    team_memberships: [
      {
        _id: "tm_a",
        team_id: TEAM,
        user_id: ALICE,
        role: "member",
        visibility: "full",
      },
      {
        _id: "tm_b",
        team_id: TEAM,
        user_id: BOB,
        role: "member",
        visibility: "full",
      },
    ],
    conversations: [
      {
        _id: "parent",
        user_id: ALICE,
        team_id: TEAM,
        is_private: true,
        share_token: "tok-parent",
        share_token_at: now,
        agent_type: "claude_code",
        session_id: "sid-parent",
        status: "active",
        started_at: now,
        updated_at: now,
        message_count: 1,
      },
      {
        _id: "child",
        user_id: ALICE,
        team_id: TEAM,
        is_private: true,
        parent_conversation_id: "parent",
        is_subagent: true,
        agent_type: "claude_code",
        session_id: "sid-child",
        status: "active",
        started_at: now,
        updated_at: now,
        message_count: 1,
      },
      {
        _id: "grandchild",
        user_id: ALICE,
        team_id: TEAM,
        is_private: true,
        parent_conversation_id: "child",
        is_subagent: true,
        agent_type: "claude_code",
        session_id: "sid-grandchild",
        status: "active",
        started_at: now,
        updated_at: now,
        message_count: 1,
      },
    ],
    session_participants: [],
    share_redemptions: [],
    session_owners: [],
    ...extra,
  });
}

describe("subtree sharing and rung cap", () => {
  test("sharing a parent via share link shares its child and grandchild", async () => {
    const db = makeTreeDb({
      share_redemptions: [
        {
          _id: "sr_1",
          conversation_id: "parent",
          user_id: BOB,
          token: "tok-parent",
          used_at: Date.now(),
        },
      ],
    });
    const ctx = makeCtx(db, BOB);
    const child = await db.get("child");
    const grandchild = await db.get("grandchild");

    expect(await checkConversationAccess(ctx, BOB, child)).toBe("shared");
    expect(await checkConversationAccess(ctx, BOB, grandchild)).toBe("shared");
    expect((await participantStanding(ctx, BOB, child))?.rung).toBe("view");
    expect((await participantStanding(ctx, BOB, grandchild))?.rung).toBe(
      "view",
    );
  });

  test("sharing a parent via team visibility shares private descendants", async () => {
    const db = makeTreeDb();
    await db.patch("parent", { is_private: false });
    const ctx = makeCtx(db, BOB);
    const child = await db.get("child");
    const grandchild = await db.get("grandchild");

    expect(await checkConversationAccess(ctx, BOB, child)).toBe("team");
    expect(await checkConversationAccess(ctx, BOB, grandchild)).toBe("team");
    expect((await participantStanding(ctx, BOB, child))?.rung).toBe("drive");
    expect((await participantStanding(ctx, BOB, grandchild))?.rung).toBe(
      "drive",
    );
  });

  test("a person's rung on a child is capped at their rung on the parent", async () => {
    const now = Date.now();
    const db = makeTreeDb({
      share_redemptions: [
        {
          _id: "sr_1",
          conversation_id: "parent",
          user_id: BOB,
          token: "tok-parent",
          used_at: now,
        },
      ],
      session_participants: [
        {
          _id: "sp_child",
          conversation_id: "child",
          user_id: BOB,
          rung: "drive",
          granted_by: ALICE,
          revision: 1,
          updated_at: now,
        },
      ],
    });
    const ctx = makeCtx(db, BOB);
    const child = await db.get("child");
    const grandchild = await db.get("grandchild");

    expect((await participantStanding(ctx, BOB, child))?.rung).toBe("view");
    expect((await participantStanding(ctx, BOB, grandchild))?.rung).toBe(
      "view",
    );
  });

  test("lowering a person's rung on the parent lowers their effective rung across the subtree", async () => {
    const db = makeTreeDb();
    await db.patch("parent", { is_private: false });
    const aliceCtx = makeCtx(db, ALICE);

    const lowered = await (lower as any)._handler(aliceCtx, {
      conversation_id: "parent",
      user_id: BOB,
      rung: "suggest",
    });
    expect(lowered.status).toBe("lowered");

    const child = await db.get("child");
    const grandchild = await db.get("grandchild");
    expect((await participantStanding(aliceCtx, BOB, child))?.rung).toBe(
      "suggest",
    );
    expect((await participantStanding(aliceCtx, BOB, grandchild))?.rung).toBe(
      "suggest",
    );
  });

  test("lowering parent rung ends child steer claims, caps requests display, and lower compares stored rung", async () => {
    const now = Date.now();
    const db = makeTreeDb({
      session_participants: [
        {
          _id: "sp_child_bob",
          conversation_id: "child",
          user_id: BOB,
          rung: "drive",
          granted_by: ALICE,
          revision: 1,
          updated_at: now,
        },
      ],
      claims: [
        {
          _id: "claim_child_steer",
          kind: "steer",
          conversation_id: "child",
          holder: BOB,
          token: 1,
          lease_until: now + 60_000,
        },
      ],
    });
    await db.patch("parent", { is_private: false });
    const aliceCtx = makeCtx(db, ALICE);

    const loweredParent = await (lower as any)._handler(aliceCtx, {
      conversation_id: "parent",
      user_id: BOB,
      rung: "suggest",
    });
    expect(loweredParent.status).toBe("lowered");

    const childClaim = await db.get("claim_child_steer");
    expect(childClaim.holder).toBeUndefined();

    const childReqs = await (requests as any)._handler(aliceCtx, {
      conversation_id: "child",
    });
    expect(childReqs[0]?.rung).toBe("suggest");

    const loweredChild = await (lower as any)._handler(aliceCtx, {
      conversation_id: "child",
      user_id: BOB,
      rung: "suggest",
    });
    expect(loweredChild.status).toBe("lowered");
  });

  test("grant and request refuse a rung on a child above the parent rung", async () => {
    const now = Date.now();
    const db = makeTreeDb({
      share_redemptions: [
        {
          _id: "sr_1",
          conversation_id: "parent",
          user_id: BOB,
          token: "tok-parent",
          used_at: now,
        },
      ],
    });

    const reqRes = await (request as any)._handler(makeCtx(db, BOB), {
      conversation_id: "child",
      rung: "drive",
    });
    expect(reqRes).toEqual({ status: "forbidden" });

    const grantRes = await (grant as any)._handler(makeCtx(db, ALICE), {
      conversation_id: "child",
      user_id: BOB,
      rung: "drive",
      requested_at: null,
    });
    expect(grantRes).toEqual({ status: "forbidden" });
  });

  test("a private message fork of another user's shared session does not inherit parent access", async () => {
    const now = Date.now();
    const db = makeTreeDb();
    await db.patch("parent", { is_private: false });
    await db.insert("conversations", {
      _id: "bob_fork",
      user_id: BOB,
      team_id: TEAM,
      is_private: true,
      parent_conversation_id: "parent",
      parent_message_uuid: "msg-42",
      agent_type: "claude_code",
      session_id: "sid-bob-fork",
      status: "active",
      started_at: now,
      updated_at: now,
      message_count: 1,
    });

    const fork = await db.get("bob_fork");
    expect(await checkConversationAccess(makeCtx(db, ALICE), ALICE, fork)).toBe(
      "denied",
    );
    expect(
      await participantStanding(makeCtx(db, ALICE), ALICE, fork),
    ).toBeNull();
  });

  test("a child marked team_visibility private or in another team does not inherit parent access", async () => {
    const now = Date.now();
    const db = makeTreeDb();
    await db.patch("parent", { is_private: false });
    await db.patch("child", { team_visibility: "private" });
    await db.insert("conversations", {
      _id: "other_team_child",
      user_id: ALICE,
      team_id: "teams_other",
      is_private: true,
      parent_conversation_id: "parent",
      is_subagent: true,
      agent_type: "claude_code",
      session_id: "sid-other-team",
      status: "active",
      started_at: now,
      updated_at: now,
      message_count: 1,
    });

    expect(
      await checkConversationAccess(
        makeCtx(db, BOB),
        BOB,
        await db.get("child"),
      ),
    ).toBe("denied");
    expect(
      await checkConversationAccess(
        makeCtx(db, BOB),
        BOB,
        await db.get("other_team_child"),
      ),
    ).toBe("denied");
  });

  test("inherited ancestor access never elevates to owner", async () => {
    const now = Date.now();
    const db = makeTreeDb({
      session_owners: [
        {
          _id: "so_parent_bob",
          conversation_id: "parent",
          user_id: BOB,
          added_at: now,
        },
      ],
    });
    const child = await db.get("child");
    expect(await checkConversationAccess(makeCtx(db, BOB), BOB, child)).toBe(
      "shared",
    );
  });

  test("clearParentMessageUuid refuses turning a fork of another user's session into a nesting child", async () => {
    const now = Date.now();
    const db = makeTreeDb();
    await db.insert("conversations", {
      _id: "bob_fork",
      user_id: BOB,
      team_id: TEAM,
      is_private: true,
      parent_conversation_id: "parent",
      parent_message_uuid: "msg-42",
      agent_type: "claude_code",
      session_id: "sid-bob-fork",
      status: "active",
      started_at: now,
      updated_at: now,
      message_count: 1,
    });

    await expect(
      (clearParentMessageUuid as any)._handler(makeCtx(db, BOB), {
        conversation_id: "bob_fork",
      }),
    ).rejects.toThrow();
  });
});

describe("takeover isolation", () => {
  test("taking over the parent does not take over its child", async () => {
    const now = Date.now();
    const db = makeTreeDb({
      execution_bindings: [
        {
          _id: "eb_parent",
          conversation_id: "parent",
          user_id: ALICE,
          owner_device_id: "mac-1",
          epoch: 1,
          state: "ready",
          claim_id: "rl_parent",
          daemon_boot_id: "boot-1",
          capabilities: ["steer-baton-v1", "takeover-fence-v1"],
        },
        {
          _id: "eb_child",
          conversation_id: "child",
          user_id: ALICE,
          owner_device_id: "mac-1",
          epoch: 1,
          state: "ready",
          claim_id: "rl_child",
          daemon_boot_id: "boot-1",
          capabilities: ["steer-baton-v1", "takeover-fence-v1"],
        },
      ],
      run_leases: [
        {
          _id: "rl_p_doc",
          conversation_id: "parent",
          binding_id: "eb_parent",
          boot: "boot-1",
          claim_id: "rl_parent",
          run: 1,
          fencing_token: "ft-p",
          expires_at: now + 60_000,
        },
        {
          _id: "rl_c_doc",
          conversation_id: "child",
          binding_id: "eb_child",
          boot: "boot-1",
          claim_id: "rl_child",
          run: 1,
          fencing_token: "ft-c",
          expires_at: now + 60_000,
        },
      ],
      conversation_execution_heads: [
        {
          _id: "eh_parent",
          conversation_id: "parent",
          current_epoch: 1,
          last_event_seq: 1,
        },
        {
          _id: "eh_child",
          conversation_id: "child",
          current_epoch: 1,
          last_event_seq: 1,
        },
      ],
      run_turn_projections: [
        {
          _id: "rtp_parent",
          conversation_id: "parent",
          binding_id: "eb_parent",
          run: 1,
          status: "active",
          projection_version: TURN_STARTER_PROJECTION_VERSION,
          open_turn: {
            id: "turn-p",
            start_event_seq: 1,
            starter: { kind: "person", id: BOB },
          },
        },
        {
          _id: "rtp_child",
          conversation_id: "child",
          binding_id: "eb_child",
          run: 1,
          status: "active",
          projection_version: TURN_STARTER_PROJECTION_VERSION,
          open_turn: {
            id: "turn-c",
            start_event_seq: 1,
            starter: { kind: "person", id: BOB },
          },
        },
      ],
      claims: [
        {
          _id: "claim_steer_p",
          kind: "steer",
          conversation_id: "parent",
          holder: BOB,
          token: 2,
          lease_until: now + 60_000,
        },
        {
          _id: "claim_steer_c",
          kind: "steer",
          conversation_id: "child",
          holder: BOB,
          token: 2,
          lease_until: now + 60_000,
        },
      ],
    });
    await db.patch("parent", {
      execution_protocol_state: "fenced",
      owner_device_id: "mac-1",
      is_private: false,
    });
    await db.patch("child", {
      execution_protocol_state: "fenced",
      owner_device_id: "mac-1",
      is_private: false,
    });

    const result = await (takeOverSteer as any)._handler(makeCtx(db, ALICE), {
      conversation_id: "parent",
      expected: { id: "turn-p", run: 1, start_event_seq: 1 },
      expected_holder: BOB,
      expected_token: 2,
    });
    expect(result.status).toBe("granted");

    const parentClaim = await db.get("claim_steer_p");
    const childClaim = await db.get("claim_steer_c");
    expect(parentClaim.holder).toBe(ALICE);
    expect(childClaim.takeover).toBeUndefined();
    expect(childClaim.holder).toBe(BOB);
  });
});
