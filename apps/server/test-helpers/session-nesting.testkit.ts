import type { Id } from "../convex/_generated/dataModel";
import type { serverTest } from "./database.testkit";
import { fixtureRows } from "./rows.testkit";

export type Ids = {
  alice: Id<"users">;
  bob: Id<"users">;
  carol: Id<"users">;
  bot: Id<"users">;
  teamA: Id<"teams">;
  teamB: Id<"teams">;
};

export async function world(t: ReturnType<typeof serverTest>, seed: string) {
  return t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, seed);
    const alice = await rows.user({ name: "Alice" });
    const bob = await rows.user({ name: "Bob" });
    const carol = await rows.user({ name: "Carol" });
    const bot = await rows.user({ name: "Bot" });
    const teamA = await rows.team();
    const teamB = await rows.team();
    for (const user of [alice, bob, bot])
      await rows.membership(user, teamA, { visibility: "full" });
    await rows.membership(carol, teamB, { visibility: "full" });
    return { alice, bob, carol, bot, teamA, teamB } satisfies Ids;
  });
}
