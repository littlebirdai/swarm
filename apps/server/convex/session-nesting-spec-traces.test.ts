import { describe, expect, test } from "bun:test";
import type { Id } from "./_generated/dataModel";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { type Ids, world } from "../test-helpers/session-nesting.testkit";
import { api } from "./_generated/api";
import { canAccessConversation } from "./lib/access";
import {
  participantStanding,
  sessionOwnerOf,
} from "./lib/participant-access.rules";
import { checkConversationAccess } from "./privacy";
import { retainSessionCreator } from "./sessionLaunch";

type Test = ReturnType<typeof serverTest>;

async function addCoOwner(
  t: Test,
  ids: Ids,
  conversation: Id<"conversations">,
  owner: Id<"users">,
) {
  return asUser(t, ids.alice).mutation(api.sessionOwnership.addSessionOwner, {
    session_id: String(conversation),
    owner: String(owner),
  });
}

describe("access against the matched ancestor", () => {
  test("A-01 a private middle child blocks inheritance for its grandchild", async () => {
    const t = serverTest();
    const ids = await world(t, "a01");
    const access = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "a01-rows");
      const root = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        is_private: false,
      });
      const child = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        team_visibility: "private",
        parent_conversation_id: root,
      });
      const grandchild = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: child,
      });
      return checkConversationAccess(
        ctx,
        ids.bob,
        (await ctx.db.get(grandchild))!,
      );
    });
    expect(access).toBe("denied");
  });

  test.failing(
    "A-02 a personal child under a team root does not inherit team access",
    async () => {
      const t = serverTest();
      const ids = await world(t, "a02");
      const access = await t.run(async (ctx) => {
        const rows = fixtureRows(ctx.db, "a02-rows");
        const root = await rows.conversation(ids.alice, {
          team_id: ids.teamA,
          is_private: false,
        });
        const child = await rows.conversation(ids.alice, {
          parent_conversation_id: root,
        });
        return checkConversationAccess(
          ctx,
          ids.bob,
          (await ctx.db.get(child))!,
        );
      });
      expect(access).toBe("denied");
    },
  );

  test.failing(
    "A-03 team A root, personal child, team B grandchild: a team A member is denied",
    async () => {
      const t = serverTest();
      const ids = await world(t, "a03");
      const access = await t.run(async (ctx) => {
        const rows = fixtureRows(ctx.db, "a03-rows");
        const root = await rows.conversation(ids.alice, {
          team_id: ids.teamA,
          is_private: false,
        });
        const child = await rows.conversation(ids.alice, {
          parent_conversation_id: root,
        });
        const grandchild = await rows.conversation(ids.alice, {
          team_id: ids.teamB,
          parent_conversation_id: child,
        });
        return checkConversationAccess(
          ctx,
          ids.bob,
          (await ctx.db.get(grandchild))!,
        );
      });
      expect(access).toBe("denied");
    },
  );

  test.failing(
    "A-04 the nesting owner is the seat owner, not the bot runner: Alice reads the root and is denied the child",
    async () => {
      const t = serverTest();
      const ids = await world(t, "a04");
      const access = await t.run(async (ctx) => {
        const rows = fixtureRows(ctx.db, "a04-rows");
        const seat = (owner: Id<"users">) =>
          ({ seat_owner_id: owner }) as Record<string, unknown>;
        const root = await rows.conversation(ids.bot, {
          team_id: ids.teamA,
          is_private: false,
          ...seat(ids.alice),
        });
        const child = await rows.conversation(ids.bot, {
          team_id: ids.teamA,
          parent_conversation_id: root,
          ...seat(ids.bob),
        });
        const rootAccess = await checkConversationAccess(
          ctx,
          ids.alice,
          (await ctx.db.get(root))!,
        );
        const childAccess = await checkConversationAccess(
          ctx,
          ids.alice,
          (await ctx.db.get(child))!,
        );
        return { rootAccess, childAccess };
      });
      expect(access.rootAccess).not.toBe("denied");
      expect(access.childAccess).toBe("denied");
    },
  );

  test.failing(
    "A-05 a co-owner of the root, added through sessionOwnership, reads a same-team child at the team tier",
    async () => {
      const t = serverTest();
      const ids = await world(t, "a05");
      const made = await t.run(async (ctx) => {
        const rows = fixtureRows(ctx.db, "a05-rows");
        const root = await rows.conversation(ids.alice, { team_id: ids.teamA });
        const child = await rows.conversation(ids.alice, {
          team_id: ids.teamA,
          parent_conversation_id: root,
        });
        return { root, child };
      });
      await addCoOwner(t, ids, made.root, ids.bob);
      const access = await t.run(async (ctx) =>
        checkConversationAccess(ctx, ids.bob, (await ctx.db.get(made.child))!),
      );
      expect(access).toBe("team");
    },
  );

  test("A-06 a redeemed share link on a grandchild reads, but writes nothing without parent standing", async () => {
    const t = serverTest();
    const ids = await world(t, "a06");
    const result = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "a06-rows");
      const root = await rows.conversation(ids.alice, { team_id: ids.teamA });
      const child = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: root,
      });
      const grandchild = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: child,
        share_token: "grandchild-token",
      });
      await ctx.db.insert("share_redemptions", {
        conversation_id: grandchild,
        user_id: ids.carol,
        token: "grandchild-token",
        used_at: Date.now(),
      });
      const doc = (await ctx.db.get(grandchild))!;
      return {
        read: await checkConversationAccess(ctx, ids.carol, doc),
        write: await participantStanding(ctx, ids.carol, doc),
      };
    });
    expect(result.read).toBe("shared");
    expect(result.write).toBeNull();
  });

  test.failing(
    "A-07 a child whose parent row is gone caps every non-owner write rung at none",
    async () => {
      const t = serverTest();
      const ids = await world(t, "a07");
      const standing = await t.run(async (ctx) => {
        const rows = fixtureRows(ctx.db, "a07-rows");
        const root = await rows.conversation(ids.alice, { team_id: ids.teamA });
        const child = await rows.conversation(ids.alice, {
          team_id: ids.teamA,
          is_private: false,
          parent_conversation_id: root,
        });
        await ctx.db.delete(root);
        return participantStanding(ctx, ids.bob, (await ctx.db.get(child))!);
      });
      expect(standing).toBeNull();
    },
  );
});

describe("access decisions of rounds 3 and 4", () => {
  test.failing(
    "A-08 a private root still lends to its co-owner at the team tier",
    async () => {
      const t = serverTest();
      const ids = await world(t, "a08");
      const made = await t.run(async (ctx) => {
        const rows = fixtureRows(ctx.db, "a08-rows");
        const root = await rows.conversation(ids.alice, {
          team_id: ids.teamA,
          team_visibility: "private",
        });
        const child = await rows.conversation(ids.alice, {
          team_id: ids.teamA,
          parent_conversation_id: root,
        });
        return { root, child };
      });
      await addCoOwner(t, ids, made.root, ids.bob);
      const access = await t.run(async (ctx) =>
        checkConversationAccess(ctx, ids.bob, (await ctx.db.get(made.child))!),
      );
      expect(access).toBe("team");
    },
  );

  test("A-09 a share link on a private root lends shared to a same-team child", async () => {
    const t = serverTest();
    const ids = await world(t, "a09");
    const access = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "a09-rows");
      const root = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        team_visibility: "private",
        share_token: "root-token",
      });
      await ctx.db.insert("share_redemptions", {
        conversation_id: root,
        user_id: ids.carol,
        token: "root-token",
        used_at: Date.now(),
      });
      const child = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: root,
      });
      return checkConversationAccess(
        ctx,
        ids.carol,
        (await ctx.db.get(child))!,
      );
    });
    expect(access).toBe("shared");
  });

  test("A-10 a co-owner of a personal root reads its personal child at the shared tier", async () => {
    const t = serverTest();
    const ids = await world(t, "a10");
    const access = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, "a10-rows");
      const root = await rows.conversation(ids.alice, {});
      await retainSessionCreator(ctx, root, ids.carol, ids.alice);
      const child = await rows.conversation(ids.alice, {
        parent_conversation_id: root,
      });
      return checkConversationAccess(
        ctx,
        ids.carol,
        (await ctx.db.get(child))!,
      );
    });
    expect(access).toBe("shared");
  });

  test.failing(
    "A-11 a co-owner added on a child through sessionOwnership is capped by the parent's rung",
    async () => {
      const t = serverTest();
      const ids = await world(t, "a11");
      const child = await t.run(async (ctx) => {
        const rows = fixtureRows(ctx.db, "a11-rows");
        const root = await rows.conversation(ids.alice, { team_id: ids.teamA });
        return rows.conversation(ids.alice, {
          team_id: ids.teamA,
          parent_conversation_id: root,
        });
      });
      await addCoOwner(t, ids, child, ids.bob);
      const standing = await t.run(async (ctx) =>
        participantStanding(ctx, ids.bob, (await ctx.db.get(child))!),
      );
      expect(standing).toBeNull();
    },
  );

  test.failing(
    "A-12 adding a co-owner never changes the session's owner identity",
    async () => {
      const t = serverTest();
      const ids = await world(t, "a12");
      const root = await t.run(async (ctx) =>
        fixtureRows(ctx.db, "a12-rows").conversation(ids.alice, {
          team_id: ids.teamA,
        }),
      );
      await addCoOwner(t, ids, root, ids.bob);
      const identity = await t.run(async (ctx) =>
        sessionOwnerOf((await ctx.db.get(root))!),
      );
      expect(identity).toBe(ids.alice);
    },
  );
});

describe("one access function on every surface", () => {
  test.failing(
    "S-01 the child listing hides a child the viewer cannot read",
    async () => {
      const t = serverTest();
      const ids = await world(t, "s01");
      const root = await t.run(async (ctx) => {
        const rows = fixtureRows(ctx.db, "s01-rows");
        const root = await rows.conversation(ids.alice, {
          team_id: ids.teamA,
          is_private: false,
        });
        await rows.conversation(ids.alice, {
          title: "secret child",
          team_visibility: "private",
          team_id: ids.teamA,
          parent_conversation_id: root,
        });
        return root;
      });
      const meta = await asUser(t, ids.bob).query(
        api.conversationReads.getConversationWithMeta,
        { conversation_id: root },
      );
      if (
        !meta ||
        !("child_conversations" in meta) ||
        !Array.isArray(meta.child_conversations)
      )
        throw new Error("Expected the root's child listing");
      expect(meta.child_conversations).not.toContainEqual(
        expect.objectContaining({ title: "secret child" }),
      );
    },
  );

  test.failing(
    "S-02 the owner-or-team helper agrees with the access function on an inherited child",
    async () => {
      const t = serverTest();
      const ids = await world(t, "s02");
      const result = await t.run(async (ctx) => {
        const rows = fixtureRows(ctx.db, "s02-rows");
        const root = await rows.conversation(ids.alice, {
          team_id: ids.teamA,
          is_private: false,
        });
        const child = await rows.conversation(ids.alice, {
          team_id: ids.teamA,
          parent_conversation_id: root,
        });
        const doc = (await ctx.db.get(child))!;
        return {
          access: await checkConversationAccess(ctx, ids.bob, doc),
          helper: await canAccessConversation(ctx, ids.bob, doc),
        };
      });
      expect(result.access).toBe("team");
      expect(result.helper).toBe(true);
    },
  );

  async function rosterViewing(seed: string, childPrivate: boolean) {
    const t = serverTest();
    const ids = await world(t, seed);
    const child = await t.run(async (ctx) => {
      const rows = fixtureRows(ctx.db, `${seed}-rows`);
      const root = await rows.conversation(ids.alice, {
        team_id: ids.teamA,
        is_private: false,
      });
      return rows.conversation(ids.alice, {
        team_id: ids.teamA,
        parent_conversation_id: root,
        ...(childPrivate ? { team_visibility: "private" as const } : {}),
      });
    });
    await asUser(t, ids.alice).mutation(api.pushRouter.reportPresence, {
      focused: true,
      idle_ms: 0,
      viewing_conversation_id: child,
    });
    const members = await asUser(t, ids.bob).query(api.teams.getTeamMembers, {
      team_id: ids.teamA,
    });
    const alice = (members ?? []).find(
      (m: { _id?: string; user_id?: string } | null) =>
        m && String(m._id ?? m.user_id) === String(ids.alice),
    ) as { viewing_conversation_id?: string } | undefined;
    return { child, seen: alice?.viewing_conversation_id };
  }

  test("S-03 the presence roster never shows a teammate a private child", async () => {
    const { seen } = await rosterViewing("s03", true);
    expect(seen).toBeUndefined();
  });

  test.failing(
    "S-04 the presence roster shows a teammate a child he reads through inheritance",
    async () => {
      const { child, seen } = await rosterViewing("s04", false);
      expect(String(seen)).toBe(String(child));
    },
  );
});
