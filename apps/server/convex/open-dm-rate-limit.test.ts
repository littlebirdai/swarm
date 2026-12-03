import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

async function fixture(mateCount: number) {
  const t = serverTest();
  const ids = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "open dm rate limit");
    const team = await rows.team({ features: { chat: true } });
    const me = await rows.user({ name: "Alice", email: "alice@x.test" });
    await rows.membership(me, team);
    const mates: Id<"users">[] = [];
    for (let i = 0; i < mateCount; i++) {
      const mate = await rows.user({
        name: `Mate ${i}`,
        email: `mate${i}@x.test`,
      });
      await rows.membership(mate, team);
      mates.push(mate);
    }
    return { team, me, mates };
  });
  return { t, ...ids };
}

describe("openDm rate limit", () => {
  test("reopening an existing DM never spends the room creation limit", async () => {
    const f = await fixture(1);
    const alice = asUser(f.t, f.me);
    const args = { team_id: f.team, member_ids: [f.mates[0]!] };
    const first = await alice.mutation(api.chat.openDm, args);
    expect(first.created).toBe(true);
    for (let i = 0; i < 15; i++) {
      const again = await alice.mutation(api.chat.openDm, args);
      expect(again.created).toBe(false);
      expect(again.channel_id).toBe(first.channel_id);
    }
    const channels = await f.t.run(({ db }) =>
      db.query("chat_channels").collect(),
    );
    expect(channels.map((c) => c._id)).toEqual([first.channel_id]);
  });

  test("the eleventh new DM in one window is refused", async () => {
    const f = await fixture(11);
    const alice = asUser(f.t, f.me);
    for (const mate of f.mates.slice(0, 10)) {
      const room = await alice.mutation(api.chat.openDm, {
        team_id: f.team,
        member_ids: [mate],
      });
      expect(room.created).toBe(true);
    }
    await expect(
      alice.mutation(api.chat.openDm, {
        team_id: f.team,
        member_ids: [f.mates[10]!],
      }),
    ).rejects.toThrow("Rate limit");
  });
});
