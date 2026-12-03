import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

const token = "f".repeat(64);
const now = 1_800_000_000_000;
const hour = 60 * 60 * 1000;
const bystanderCount = 8;
const bystanderSessions = 10;

async function fixture(documentsRead?: number) {
  const t = serverTest(documentsRead ? { documentsRead } : undefined);
  const ids = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "cli feed member filter");
    const team = await rows.team();
    const me = await rows.user({ name: "Runner", email: "runner@x.test" });
    const dana = await rows.user({ name: "Dana", email: "dana@x.test" });
    const hidden = await rows.user({
      name: "Quiet",
      email: "quiet@x.test",
      activity_visibility: "hidden",
    });
    await rows.token(me, token);
    for (const user of [me, dana, hidden]) await rows.membership(user, team);
    const shared = (
      session_id: string,
      updated_at: number,
      title?: string,
    ) => ({
      session_id,
      title,
      team_id: team,
      is_private: false,
      updated_at,
    });
    await rows.conversation(me, shared("mine-recent", now - hour));
    await rows.conversation(
      dana,
      shared("dana-deploy", now - 2 * hour, "deploy fix"),
    );
    await rows.conversation(
      dana,
      shared("dana-other", now - 3 * hour, "notes"),
    );
    await rows.conversation(
      dana,
      shared("dana-old", now - 100 * hour, "deploy old"),
    );
    await rows.conversation(dana, {
      ...shared("dana-private", now - 4 * hour),
      is_private: true,
    });
    await rows.conversation(hidden, shared("quiet-shared", now - 5 * hour));
    let ownedByMe: Id<"conversations"> | null = null;
    for (let b = 0; b < bystanderCount; b++) {
      const mate = await rows.user({
        name: `Bystander ${b}`,
        email: `bystander${b}@x.test`,
      });
      await rows.membership(mate, team);
      for (let s = 0; s < bystanderSessions; s++) {
        const conv = await rows.conversation(
          mate,
          shared(`bystander-${b}-${s}`, now - (6 + s) * hour),
        );
        ownedByMe ??= conv;
      }
    }
    await db.insert("session_owners", {
      conversation_id: ownedByMe!,
      user_id: me,
      added_by: me,
      added_at: now,
    });
    return { team };
  });
  return { t, ...ids };
}

async function feed(
  f: Awaited<ReturnType<typeof fixture>>,
  args: {
    member_name?: string;
    mine_only?: boolean;
    query?: string;
    start_time?: number;
  } = {},
) {
  const result = await f.t.query(api.cliFeed.feedForCLI, {
    api_token: token,
    team_id: f.team,
    limit: 100,
    end_time: now,
    ...args,
  });
  if (!result.conversations) return { error: result.error };
  return {
    sessions: result.conversations.map((row) => row.session_id).sort(),
  };
}

describe("feedForCLI member filter", () => {
  test("a teammate's feed lists only that teammate's visible sessions", async () => {
    const f = await fixture();
    expect(await feed(f, { member_name: "dana" })).toEqual({
      sessions: ["dana-deploy", "dana-old", "dana-other"],
    });
    expect(
      await feed(f, { member_name: "dana", start_time: now - 10 * hour }),
    ).toEqual({ sessions: ["dana-deploy", "dana-other"] });
    expect(await feed(f, { member_name: "dana", query: "deploy" })).toEqual({
      sessions: ["dana-deploy", "dana-old"],
    });
  });

  test("a teammate's feed reads none of the other teammates' sessions", async () => {
    const f = await fixture(60);
    expect(await feed(f, { member_name: "dana" })).toEqual({
      sessions: ["dana-deploy", "dana-old", "dana-other"],
    });
  });

  test("the caller's own name lists only the caller's sessions", async () => {
    const f = await fixture();
    expect(await feed(f, { member_name: "runner" })).toEqual({
      sessions: ["mine-recent"],
    });
  });

  test("a hidden teammate's feed is empty", async () => {
    const f = await fixture();
    expect(await feed(f, { member_name: "quiet" })).toEqual({ sessions: [] });
  });

  test("an unknown name is an error", async () => {
    const f = await fixture();
    expect(await feed(f, { member_name: "nobody" })).toEqual({
      error: 'No team member found matching "nobody"',
    });
  });

  test("mine only keeps the caller's sessions and the sessions the caller owns", async () => {
    const f = await fixture();
    expect(await feed(f, { mine_only: true })).toEqual({
      sessions: ["bystander-0-0", "mine-recent"],
    });
  });
});
