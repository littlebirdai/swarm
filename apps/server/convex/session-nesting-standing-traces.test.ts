import { describe, expect, test } from "bun:test";
import type { Id } from "./_generated/dataModel";
import {
  asUser,
  countDatabaseReads,
  serverTest,
} from "../test-helpers/database.testkit";
import { fixtureRows, type NewRow } from "../test-helpers/rows.testkit";
import { type Ids, world } from "../test-helpers/session-nesting.testkit";
import { api } from "./_generated/api";
import { closeSetsAsideOnServer } from "./lib/closeAside";
import { lapseIdleRungs } from "./lib/participant-lapse.state";
import { participantStanding } from "./lib/participant-access.rules";
import { killConversation } from "./lib/sessionRestartHelpers";
import { checkConversationAccess } from "./privacy";

describe("write paths use the owner standing", () => {
  async function owners(seed: string, onChild: boolean) {
    const t = serverTest();
    const ids = await world(t, seed);
    const made = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, `${seed}-rows`);
      const dave = await rows.user({ name: "Dave" });
      await rows.membership(dave, ids.teamA, { visibility: "full" });
      const root = await rows.conversation(ids.alice, { team_id: ids.teamA });
      const target = onChild
        ? await rows.conversation(ids.alice, {
            team_id: ids.teamA,
            parent_conversation_id: root,
            is_subagent: true,
          })
        : root;
      return { dave, target };
    });
    const add = (owner: Id<"users">) =>
      asUser(t, ids.alice).mutation(api.sessionOwnership.addSessionOwner, {
        session_id: String(made.target),
        owner: String(owner),
      });
    return { t, ids, ...made, add };
  }

  async function tryKill(
    t: ReturnType<typeof serverTest>,
    user: Id<"users">,
    target: Id<"conversations">,
  ) {
    return t.run(async (ctx) => {
      try {
        await killConversation(ctx, user, { conversation_id: target });
        return "killed";
      } catch (error) {
        return String(error);
      }
    });
  }

  test("W-01 the first of two co-owners of a root, added through sessionOwnership, may kill it", async () => {
    const { t, ids, dave, target, add } = await owners("w01", false);
    await add(ids.bob);
    await add(dave);
    expect(await tryKill(t, ids.bob, target)).toBe("killed");
  });

  test("W-02 a co-owner of a child with no standing on the parent may not kill it", async () => {
    const { t, ids, target, add } = await owners("w02", true);
    await add(ids.bob);
    expect(await tryKill(t, ids.bob, target)).toContain("Not authorized");
  });
});

describe("lease teardown and lapse", () => {
  async function steerOnChild(seed: string) {
    const t = serverTest();
    const ids = await world(t, seed);
    const made = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, `${seed}-rows`);
      const root = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        is_private: false,
      });
      const other = await rows.conversation(ids.alice, { team_id: ids.teamA });
      const child = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: root,
        is_subagent: true,
      });
      await rows.token(ids.alice, `${seed}-token`);
      const claim = await ctx.db.insert("claims", {
        conversation_id: child,
        kind: "steer",
        holder: ids.bob,
        token: 1,
        lease_until: Date.now() + 60_000,
      });
      return { root, other, child, claim };
    });
    return { t, ids, ...made, token: `${seed}-token` };
  }

  test("T-00 a teammate holds a steer lease on a child he reads through the root", async () => {
    const { t, ids, child, claim } = await steerOnChild("t00");
    const state = await t.run(async (ctx) => ({
      claim: await ctx.db.get(claim),
      access: await checkConversationAccess(
        ctx,
        ids.bob,
        (await ctx.db.get(child))!,
      ),
    }));
    expect(state.claim).not.toBeNull();
    expect(state.access).toBe("team");
  });

  test("T-01 unlinking the child ends the steer lease the root lent", async () => {
    const { t, child, claim, token } = await steerOnChild("t01");
    const sessionId = await t.run(
      async (ctx) => (await ctx.db.get(child))!.session_id,
    );
    await t.mutation(api.sessionHierarchy.adminUnlinkSession, {
      session_id: sessionId,
      api_token: token,
    });
    expect((await t.run((ctx) => ctx.db.get(claim)))?.holder).toBeUndefined();
  });

  test("T-02 making the root private ends the steer lease on its child", async () => {
    const { t, ids, root, claim } = await steerOnChild("t02");
    await asUser(t, ids.alice).mutation(api.conversationPrivacy.setPrivacy, {
      conversation_id: root,
      is_private: true,
    });
    expect((await t.run((ctx) => ctx.db.get(claim)))?.holder).toBeUndefined();
  });

  test("losing the parent's access removes the child's type grant", async () => {
    const { t, ids, root, child } = await steerOnChild("type-grant");
    const grant = await t.run(async ({ db }) => {
      await db.patch(root, { owner_device_id: "typing-device" });
      await db.patch(child, { owner_device_id: "typing-device" });
      const now = Date.now();
      const fields = {
        user_id: ids.bob,
        granted_by: ids.alice,
        rung: "type" as const,
        device_id: "typing-device",
        revision: 1,
        updated_at: now,
      };
      await db.insert("session_participants", {
        conversation_id: root,
        ...fields,
      });
      return db.insert("session_participants", {
        conversation_id: child,
        ...fields,
      });
    });
    await asUser(t, ids.alice).mutation(api.conversationPrivacy.setPrivacy, {
      conversation_id: root,
      is_private: true,
    });
    expect(await t.run(({ db }) => db.get(grant))).toBeNull();
  });

  test("T-03 re-parenting the child under a private root ends the steer lease", async () => {
    const { t, other, child, claim, token } = await steerOnChild("t03");
    const sessions = await t.run(async (ctx) => ({
      parent: (await ctx.db.get(other))!.session_id,
      child: (await ctx.db.get(child))!.session_id,
    }));
    await t.mutation(api.sessionHierarchy.adminLinkChildrenBySessionId, {
      parent_session_id: sessions.parent,
      child_session_ids: [sessions.child],
      api_token: token,
    });
    expect((await t.run((ctx) => ctx.db.get(claim)))?.holder).toBeUndefined();
  });

  test("T-04 a steer lease on a child keeps the idle root rung from lapsing", async () => {
    const { t, ids, root } = await steerOnChild("t04");
    const rung = await t.run(async (ctx) => {
      const now = Date.now();
      const row = await ctx.db.insert("session_participants", {
        conversation_id: root,
        user_id: ids.bob,
        rung: "drive",
        granted_by: ids.alice,
        granted_at: now - 3 * 60 * 60 * 1000,
        active_at: now - 3 * 60 * 60 * 1000,
        revision: 1,
        updated_at: now - 3 * 60 * 60 * 1000,
      });
      await lapseIdleRungs(ctx, "drive", now);
      return (await ctx.db.get(row))?.rung;
    });
    expect(rung).toBe("drive");
  });
});

describe("observed read costs", () => {
  async function fullTree(seed: string, rootFinished: boolean) {
    const t = serverTest();
    const ids = await world(t, seed);
    const made = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, `${seed}-rows`);
      const busy = { message_count: 3, team_id: ids.teamA };
      const root = await rows.conversation(ids.alice, {
        ...busy,
        is_private: false,
        ...(rootFinished ? { status: "completed" as const } : {}),
      });
      const child = await rows.conversation(ids.alice, {
        ...busy,
        parent_conversation_id: root,
        is_subagent: true,
      });
      const grandchild = await rows.conversation(ids.alice, {
        ...busy,
        parent_conversation_id: child,
        is_subagent: true,
      });
      const nodes = [root, child, grandchild];
      const extra = rootFinished ? 6 : 5;
      for (let i = 0; i < extra; i++)
        nodes.push(
          await rows.conversation(ids.alice, {
            ...busy,
            parent_conversation_id: root,
            is_subagent: true,
          }),
        );
      for (const id of nodes)
        await ctx.db.insert("managed_sessions", {
          conversation_id: id,
          session_id: `${seed}-${id}`,
          user_id: ids.alice,
          pid: 1,
          started_at: Date.now(),
          last_heartbeat: Date.now(),
          agent_status: "idle",
        } as NewRow<"managed_sessions">);
      return { root, grandchild };
    });
    return { t, ids, ...made };
  }

  test("O-01 access, standing and close-aside costs on a full tree stay inside the spec budgets", async () => {
    const { t, ids, root, grandchild } = await fullTree("o01", false);
    const reads = await t.run(async (ctx) => {
      const doc = (await ctx.db.get(grandchild))!;
      const access = countDatabaseReads(ctx.db);
      await checkConversationAccess({ db: access.db }, ids.bob, doc);
      const standing = countDatabaseReads(ctx.db);
      await participantStanding({ db: standing.db }, ids.bob, doc);
      const close = countDatabaseReads(ctx.db);
      await closeSetsAsideOnServer(
        { db: close.db },
        (await ctx.db.get(root))!,
        Date.now(),
      );
      return {
        access: access.reads.length,
        standing: standing.reads.length,
        close: close.reads.length,
      };
    });
    expect(reads.access).toBeLessThanOrEqual(13);
    expect(reads.standing).toBeLessThanOrEqual(29);
    expect(reads.close).toBeLessThanOrEqual(65);
  });

  test("O-02 close-aside on a finished root with eight counted descendants stays inside 65 reads", async () => {
    const { t, root } = await fullTree("o02", true);
    const reads = await t.run(async (ctx) => {
      const close = countDatabaseReads(ctx.db);
      await closeSetsAsideOnServer(
        { db: close.db },
        (await ctx.db.get(root))!,
        Date.now(),
      );
      return close.reads.length;
    });
    expect(reads).toBeLessThanOrEqual(65);
  });

  test("O-03 a co-owner on the root with redeemed links on the child and grandchild stays inside 13 and 29 reads", async () => {
    const t = serverTest();
    const ids = await world(t, "o03");
    const made = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "o03-rows");
      const root = await rows.conversation(ids.alice, { team_id: ids.teamA });
      const child = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: root,
        share_token: "child-token",
      });
      const grandchild = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: child,
        share_token: "grandchild-token",
      });
      for (const [conversation, token] of [
        [child, "child-token"],
        [grandchild, "grandchild-token"],
      ] as const)
        await ctx.db.insert("share_redemptions", {
          conversation_id: conversation,
          user_id: ids.bob,
          token,
          used_at: Date.now(),
        });
      return { root, grandchild };
    });
    await asUser(t, ids.alice).mutation(api.sessionOwnership.addSessionOwner, {
      session_id: String(made.root),
      owner: String(ids.bob),
    });
    const reads = await t.run(async (ctx) => {
      const doc = (await ctx.db.get(made.grandchild))!;
      const access = countDatabaseReads(ctx.db);
      await checkConversationAccess({ db: access.db }, ids.bob, doc);
      const standing = countDatabaseReads(ctx.db);
      await participantStanding({ db: standing.db }, ids.bob, doc);
      return { access: access.reads.length, standing: standing.reads.length };
    });
    expect(reads.access).toBeLessThanOrEqual(13);
    expect(reads.standing).toBeLessThanOrEqual(29);
  });

  test("O-04 a human root with bot-run children and redeemed links at all three levels stays inside 12 and 15 reads", async () => {
    const t = serverTest();
    const ids = await world(t, "o04");
    const made = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "o04-rows");
      const root = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        share_token: "root-token",
      });
      const child = await rows.conversation(ids.bot, {
        team_id: ids.teamA,
        parent_conversation_id: root,
        is_subagent: true,
        share_token: "child-token",
      });
      const grandchild = await rows.conversation(ids.bot, {
        team_id: ids.teamA,
        parent_conversation_id: child,
        is_subagent: true,
        share_token: "grandchild-token",
      });
      return { child, grandchild };
    });
    const bob = asUser(t, ids.bob);
    for (const share_token of ["root-token", "child-token", "grandchild-token"])
      await bob.mutation(api.conversationSharing.redeemShareToken, {
        share_token,
      });
    const reads = await t.run(async (ctx) => {
      const doc = (await ctx.db.get(made.grandchild))!;
      const access = countDatabaseReads(ctx.db);
      await checkConversationAccess({ db: access.db }, ids.bob, doc);
      const standing = countDatabaseReads(ctx.db);
      await participantStanding({ db: standing.db }, ids.bob, doc);
      return { access: access.reads.length, standing: standing.reads.length };
    });
    expect(reads.access).toBeLessThanOrEqual(12);
    expect(reads.standing).toBeLessThanOrEqual(15);
  });
});
