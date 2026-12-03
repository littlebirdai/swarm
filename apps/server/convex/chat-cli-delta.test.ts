import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { seedChatChannel } from "../test-helpers/chat-channel.testkit";

const start = 1_800_000_000_000;
let clock = start;

afterEach(() => {
  setSystemTime();
  clock = start;
});

function tick(ms = 1_000) {
  clock += ms;
  setSystemTime(new Date(clock));
}

async function fixture() {
  setSystemTime(new Date(clock));
  const t = serverTest();
  const ids = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "chat cli delta");
    const team = await rows.team({ features: { chat: true } });
    const otherTeam = await rows.team({ features: { chat: true } });
    const alice = await rows.user({ name: "Alice", email: "alice@x.test" });
    const bob = await rows.user({ name: "Bob", email: "bob@x.test" });
    const outsider = await rows.user({ name: "Eve", email: "eve@x.test" });
    await rows.membership(alice, team);
    await rows.membership(bob, team);
    await rows.membership(outsider, otherTeam);
    const channel = (name: string, teamId: Id<"teams">, kind?: "private") =>
      seedChatChannel(db, {
        team_id: teamId,
        name,
        created_by: alice,
        created_at: start,
        ...(kind ? { kind } : {}),
      });
    const general = await channel("general", team);
    const random = await channel("random", team);
    const secret = await channel("secret", team, "private");
    await db.insert("chat_channel_members", {
      channel_id: secret,
      user_id: alice,
      added_by: alice,
      added_at: start,
    });
    const foreign = await channel("foreign", otherTeam);
    return {
      team,
      aliceId: alice,
      alice,
      bob,
      outsider,
      general,
      random,
      secret,
      foreign,
    };
  });
  return {
    t,
    ...ids,
    alice: asUser(t, ids.alice),
    bob: asUser(t, ids.bob),
    outsider: asUser(t, ids.outsider),
  };
}

type Client = Awaited<ReturnType<typeof fixture>>["alice"];

async function say(
  as: Client,
  channel: Id<"chat_channels">,
  content: string,
  thread_root_id?: Id<"chat_messages">,
) {
  tick();
  const sent = await as.mutation(api.chat.sendMessage, {
    channel_id: channel,
    content,
    ...(thread_root_id ? { thread_root_id } : {}),
  });
  return sent.message_id as Id<"chat_messages">;
}

function page<T>(entry: T): Extract<T, { messages: unknown }> {
  if (!entry || typeof entry !== "object" || !("messages" in entry))
    throw new Error("expected a page");
  return entry as Extract<T, { messages: unknown }>;
}

function tagged<T>(result: T): Extract<T, { etag?: unknown }> {
  if (!result || typeof result !== "object" || !("etag" in result))
    throw new Error("expected an etag");
  return result as Extract<T, { etag?: unknown }>;
}

const contents = (rows: Array<{ content: string }> | undefined) =>
  (rows ?? []).map((row) => row.content);

describe("chat read for the CLI", () => {
  test("include_replies returns the replies of the roots on the page", async () => {
    const f = await fixture();
    const root = await say(f.alice, f.general, "deploy today?");
    await say(f.bob, f.general, "yes, after lunch", root);
    await say(f.alice, f.general, "unrelated line");

    const plain = await f.bob.query(api.chat.listMessages, {
      channel_id: f.general,
    });
    expect(contents(plain.messages)).toEqual([
      "deploy today?",
      "unrelated line",
    ]);
    expect("replies" in plain).toBe(false);

    const withReplies = await f.bob.query(api.chat.listMessages, {
      channel_id: f.general,
      include_replies: true,
    });
    expect(contents(withReplies.messages)).toEqual([
      "deploy today?",
      "unrelated line",
    ]);
    expect(contents(withReplies.replies)).toEqual(["yes, after lunch"]);
    expect(withReplies.replies?.[0].thread_root_id).toBe(root);
    expect(withReplies.authors.map((a) => a.name).sort()).toEqual([
      "Alice",
      "Bob",
    ]);
  });

  test("after returns only new lines, edited lines and new replies", async () => {
    const f = await fixture();
    const first = await say(f.alice, f.general, "first");
    const old = await say(f.alice, f.general, "old line");
    const base = await f.bob.query(api.chat.listMessages, {
      channel_id: f.general,
    });
    const cursor = base.cursor!;

    await say(f.alice, f.general, "new line");
    tick();
    await f.alice.mutation(api.chat.editMessage, {
      message_id: old,
      content: "old line, edited",
    });
    await say(f.bob, f.general, "reply to first", first);

    const delta = await f.bob.query(api.chat.listMessages, {
      channel_id: f.general,
      after: cursor,
      include_replies: true,
    });
    expect(delta.incremental).toBe(true);
    expect(contents(delta.messages)).toEqual(["old line, edited", "new line"]);
    expect(contents(delta.replies)).toEqual(["reply to first"]);
    expect(delta.threads.map((thread) => thread.root_id)).toEqual([first]);
    expect(delta.cursor).toBe(clock);

    const rootsOnly = await f.bob.query(api.chat.listMessages, {
      channel_id: f.general,
      after: cursor,
    });
    expect(contents(rootsOnly.messages)).toEqual([
      "old line, edited",
      "new line",
    ]);
    expect("replies" in rootsOnly).toBe(false);

    const quiet = await f.bob.query(api.chat.listMessages, {
      channel_id: f.general,
      after: delta.cursor,
      include_replies: true,
    });
    expect(quiet.messages).toEqual([]);
    expect(quiet.replies).toEqual([]);
    expect(quiet.cursor).toBe(delta.cursor);
  });

  test("if_none_match answers unchanged until the channel changes", async () => {
    const f = await fixture();
    await say(f.alice, f.general, "hello");
    const first = await f.bob.query(api.chat.listMessages, {
      channel_id: f.general,
      include_replies: true,
    });
    const hit = await f.bob.query(api.chat.listMessages, {
      channel_id: f.general,
      include_replies: true,
      if_none_match: first.etag,
    });
    expect(hit.unchanged).toBe(true);
    expect(hit.etag).toBe(first.etag);
    expect(hit.cursor).toBe(first.cursor);
    expect(hit.messages).toEqual([]);

    await say(f.alice, f.general, "another");
    const miss = await f.bob.query(api.chat.listMessages, {
      channel_id: f.general,
      include_replies: true,
      if_none_match: first.etag,
    });
    expect(miss.unchanged).toBeUndefined();
    expect(miss.etag).not.toBe(first.etag);
    expect(contents(miss.messages)).toEqual(["hello", "another"]);
  });

  test("a reply invalidates the etag of a read with replies", async () => {
    const f = await fixture();
    const root = await say(f.alice, f.general, "root");
    const first = await f.bob.query(api.chat.listMessages, {
      channel_id: f.general,
      include_replies: true,
    });
    await say(f.bob, f.general, "late reply", root);
    const next = await f.bob.query(api.chat.listMessages, {
      channel_id: f.general,
      include_replies: true,
      if_none_match: first.etag,
    });
    expect(next.unchanged).toBeUndefined();
    expect(contents(next.replies)).toEqual(["late reply"]);
  });
});

describe("chat read-many for the CLI", () => {
  test("reads several channels in one call and omits channels the caller cannot read", async () => {
    const f = await fixture();
    const root = await say(f.alice, f.general, "in general");
    await say(f.alice, f.general, "a reply", root);
    await say(f.alice, f.random, "in random");
    await say(f.alice, f.secret, "in secret");

    const many = await f.bob.query(api.chat.listMessagesMany, {
      channel_ids: [
        f.general,
        f.random,
        f.secret,
        f.foreign,
        "not-a-channel-id",
        f.general,
      ],
      include_replies: true,
    });
    expect(Object.keys(many.channels).sort()).toEqual(
      [f.general, f.random].map(String).sort(),
    );
    const general = page(many.channels[f.general]);
    expect(contents(general.messages)).toEqual(["in general"]);
    expect(contents(general.replies)).toEqual(["a reply"]);
    expect(contents(page(many.channels[f.random]).messages)).toEqual([
      "in random",
    ]);

    const aliceMany = await f.alice.query(api.chat.listMessagesMany, {
      channel_ids: [f.secret],
    });
    expect(contents(page(aliceMany.channels[f.secret]).messages)).toEqual([
      "in secret",
    ]);

    const outsiderMany = await f.outsider.query(api.chat.listMessagesMany, {
      channel_ids: [f.general, f.random, f.secret],
    });
    expect(outsiderMany.channels).toEqual({});
  });

  test("takes a cursor and an etag per channel", async () => {
    const f = await fixture();
    await say(f.alice, f.general, "general one");
    await say(f.alice, f.random, "random one");
    const first = await f.bob.query(api.chat.listMessagesMany, {
      channel_ids: [f.general, f.random],
    });
    const general = page(first.channels[f.general]);
    const random = page(first.channels[f.random]);

    await say(f.alice, f.general, "general two");
    const next = await f.bob.query(api.chat.listMessagesMany, {
      channel_ids: [f.general, f.random],
      after_by_channel: { [f.general]: general.cursor },
      if_none_match_by_channel: { [f.random]: random.etag },
    });
    expect(page(next.channels[f.general]).incremental).toBe(true);
    expect(contents(page(next.channels[f.general]).messages)).toEqual([
      "general two",
    ]);
    expect(next.channels[f.random]).toEqual({
      unchanged: true,
      etag: random.etag,
      cursor: random.cursor,
    });
  });

  test("reads at most 25 channels", async () => {
    const f = await fixture();
    const extra = await f.t.run(async ({ db }) => {
      const ids: Id<"chat_channels">[] = [];
      for (let i = 0; i < 30; i++)
        ids.push(
          await seedChatChannel(db, {
            team_id: f.team,
            name: `room-${i}`,
            created_by: f.aliceId,
            created_at: start,
          }),
        );
      return ids;
    });
    const many = await f.bob.query(api.chat.listMessagesMany, {
      channel_ids: extra,
    });
    expect(Object.keys(many.channels)).toHaveLength(25);
  });
});

describe("chat channel list for the CLI", () => {
  test("if_none_match answers unchanged until a line or a read mark changes the list", async () => {
    const f = await fixture();
    const line = await say(f.alice, f.general, "hello");
    const first = tagged(
      await f.bob.query(api.chat.listChannels, { team_id: f.team }),
    );
    expect(first.etag).toBeString();

    const hit = tagged(
      await f.bob.query(api.chat.listChannels, {
        team_id: f.team,
        if_none_match: first.etag,
      }),
    );
    expect("unchanged" in hit && hit.unchanged).toBe(true);
    expect(hit.etag).toBe(first.etag);

    tick();
    await f.bob.mutation(api.chat.markRead, {
      channel_id: f.general,
      last_read_message_id: line,
    });
    const afterRead = tagged(
      await f.bob.query(api.chat.listChannels, {
        team_id: f.team,
        if_none_match: first.etag,
      }),
    );
    expect("unchanged" in afterRead).toBe(false);
    expect(afterRead.channels.length).toBeGreaterThan(0);

    await say(f.alice, f.random, "new line");
    const afterLine = tagged(
      await f.bob.query(api.chat.listChannels, {
        team_id: f.team,
        if_none_match: afterRead.etag,
      }),
    );
    expect("unchanged" in afterLine).toBe(false);
    expect(afterLine.etag).not.toBe(afterRead.etag);
  });
});

describe("chat read edges for the CLI", () => {
  test("a reply filed under a root from another channel is never read with that root", async () => {
    const f = await fixture();
    const root = await say(f.alice, f.general, "root in general");
    await say(f.bob, f.general, "real reply", root);
    await f.t.run(({ db }) =>
      db.insert("chat_messages", {
        team_id: f.team,
        channel_id: f.random,
        thread_root_id: root,
        user_id: f.aliceId,
        content: "stray reply from random",
        created_at: clock + 1,
        updated_at: clock + 1,
      }),
    );
    const read = await f.bob.query(api.chat.listMessages, {
      channel_id: f.general,
      include_replies: true,
    });
    expect(contents(read.replies)).toEqual(["real reply"]);
  });

  test("a broadcast reply's reactions are listed once", async () => {
    const f = await fixture();
    const root = await say(f.alice, f.general, "root");
    tick();
    const sent = await f.bob.mutation(api.chat.sendMessage, {
      channel_id: f.general,
      content: "also in the channel",
      thread_root_id: root,
      broadcast: true,
    });
    const broadcast = sent.message_id as Id<"chat_messages">;
    await f.alice.mutation(api.chat.toggleReaction, {
      message_id: broadcast,
      emoji: "👍",
    });
    const read = await f.bob.query(api.chat.listMessages, {
      channel_id: f.general,
      include_replies: true,
    });
    expect(contents(read.messages)).toContain("also in the channel");
    expect(contents(read.replies)).toContain("also in the channel");
    expect(
      read.reactions.filter((row) => row.message_id === broadcast),
    ).toHaveLength(1);
  });

  test("the reply cap keeps the newest threads and returns replies oldest first", async () => {
    const f = await fixture();
    await f.t.run(async ({ db }) => {
      let at = clock;
      for (let thread = 0; thread < 11; thread++) {
        at += 1;
        const root = await db.insert("chat_messages", {
          team_id: f.team,
          channel_id: f.general,
          user_id: f.aliceId,
          content: `root ${thread}`,
          created_at: at,
          updated_at: at,
        });
        for (let i = 0; i < 50; i++) {
          at += 1;
          await db.insert("chat_messages", {
            team_id: f.team,
            channel_id: f.general,
            thread_root_id: root,
            user_id: f.aliceId,
            content: `reply ${thread}.${i}`,
            created_at: at,
            updated_at: at,
          });
        }
      }
    });
    const read = await f.bob.query(api.chat.listMessages, {
      channel_id: f.general,
      include_replies: true,
    });
    const replies = read.replies ?? [];
    expect(replies).toHaveLength(500);
    expect(contents(replies)).not.toContain("reply 0.49");
    expect(contents(replies)).toContain("reply 10.49");
    expect(contents(replies).at(0)).toBe("reply 1.0");
    expect(contents(replies).at(-1)).toBe("reply 10.49");
  });

  test("a full new-line scan never moves the cursor past the rows it did not read", async () => {
    const f = await fixture();
    const base = await f.bob.query(api.chat.listMessages, {
      channel_id: f.general,
    });
    const after = base.cursor;
    await f.t.run(async ({ db }) => {
      const line = (content: string, created_at: number, extra = {}) =>
        db.insert("chat_messages", {
          team_id: f.team,
          channel_id: f.general,
          user_id: f.aliceId,
          content,
          created_at,
          updated_at: created_at,
          ...extra,
        });
      const threadRoot = await line("thread root", after - 1);
      for (let i = 1; i <= 500; i++) {
        if (i === 300) {
          await line("edited late", after + i, {
            edited_at: after + 700,
          });
          continue;
        }
        await line(`reply ${i}`, after + i, { thread_root_id: threadRoot });
      }
      for (let i = 501; i <= 505; i++) await line(`unscanned ${i}`, after + i);
    });

    const seen: string[] = [];
    let cursor = after;
    for (let pageNo = 0; pageNo < 10; pageNo++) {
      const delta = await f.bob.query(api.chat.listMessages, {
        channel_id: f.general,
        after: cursor,
      });
      expect(delta.cursor).toBeGreaterThan(cursor);
      expect(delta.cursor).toBeLessThanOrEqual(after + 700);
      if (pageNo === 0) {
        expect(delta.messages).toEqual([]);
        expect(delta.cursor).toBe(after + 499);
        expect(delta.has_more).toBe(true);
      }
      seen.push(...contents(delta.messages));
      cursor = delta.cursor;
      if (!delta.has_more) break;
    }
    expect(seen.sort()).toEqual(
      [
        "edited late",
        "unscanned 501",
        "unscanned 502",
        "unscanned 503",
        "unscanned 504",
        "unscanned 505",
      ].sort(),
    );
  });
});
