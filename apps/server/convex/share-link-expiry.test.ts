import { afterEach, expect, jest, test } from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

const DAY = 24 * 60 * 60_000;
const START = 1_000_000_000;
const LINK = "expiry-link";
const WORKER_LINK = "expiry-worker-link";

afterEach(() => jest.useRealTimers());

async function world() {
  jest.useFakeTimers({ now: START });
  const t = serverTest();
  const ids = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "share-link-expiry");
    const owner = await rows.user({ name: "Owner" });
    const viewer = await rows.user({ name: "Viewer" });
    const conversation = await rows.conversation(owner, {
      share_token: LINK,
      session_id: "expiry-session",
    });
    const worker = await rows.conversation(owner, {
      share_token: WORKER_LINK,
      parent_conversation_id: conversation,
      is_subagent: true,
      title: "Worker",
    });
    return { owner, viewer, conversation, worker };
  });
  const as = (user: Id<"users">) => asUser(t, user);
  const at = (ms: number) => jest.setSystemTime(START + ms);
  const meta = async () => {
    const row = await as(ids.owner).query(
      api.conversationReads.getConversationWithMeta,
      {
        conversation_id: ids.conversation,
      },
    );
    if (!row || !("share_token" in row))
      throw new Error("Expected accessible conversation metadata");
    return row;
  };
  const stored = () => t.run(({ db }) => db.get(ids.conversation));
  return { t, ids, as, at, meta, stored };
}

test("an expired link reads as off, and every way to share again mints a new token", async () => {
  const w = await world();
  expect((await w.meta())?.share_token).toBe(LINK);
  w.at(8 * DAY);
  expect((await w.meta())?.share_token).toBeNull();
  const links = await w
    .as(w.ids.owner)
    .mutation(api.conversationLookup.getSessionLinks, {
      session_id: "expiry-session",
      api_token: "unused",
    });
  expect(links).toMatchObject({ conversation_id: w.ids.conversation });
  const fresh = (links as { share_token: string }).share_token;
  expect(fresh).not.toBe(LINK);
  expect((await w.stored())?.share_token).toBe(fresh);
  expect((await w.meta())?.share_token).toBe(fresh);
});

test("a worker with inherited access does not disclose its expired link", async () => {
  const w = await world();
  const lookup = () =>
    w.as(w.ids.viewer).query(api.conversationLookup.webGet, {
      id: String(w.ids.worker),
      share_token: LINK,
    });
  expect((await lookup())?.share_token).toBe(WORKER_LINK);
  await w.t.run(({ db }) =>
    db.patch(w.ids.conversation, { share_token_at: START + 8 * DAY }),
  );
  w.at(8 * DAY);
  expect(await lookup()).toMatchObject({ _id: w.ids.worker, access: "shared" });
  expect((await lookup())?.share_token).toBeUndefined();
});

test("pinning an expired link mints a new one, and unpinning starts a fresh lifetime", async () => {
  const w = await world();
  w.at(8 * DAY);
  const pinned = await w
    .as(w.ids.owner)
    .mutation(api.conversationSharing.pinToProfile, {
      conversation_id: w.ids.conversation,
    });
  expect(pinned.share_token).not.toBe(LINK);
  expect((await w.stored())?.share_token).toBe(pinned.share_token);
  w.at(30 * DAY);
  await w.as(w.ids.owner).mutation(api.conversationSharing.unpinFromProfile, {
    conversation_id: w.ids.conversation,
  });
  w.at(36 * DAY);
  expect((await w.meta())?.share_token).toBe(pinned.share_token);
  w.at(37 * DAY);
  expect((await w.meta())?.share_token).toBeNull();
});

test("a message link made after expiry links a new session token, and the old one is never handed out", async () => {
  const w = await world();
  const message = await w.t.run(({ db }) =>
    fixtureRows(db, "share-link-expiry-message").message(w.ids.conversation),
  );
  w.at(8 * DAY);
  const share_token = await w
    .as(w.ids.owner)
    .mutation(api.messages.generateMessageShareLink, {
      message_id: message,
      include_conversation_link: true,
    });
  const shared = await w.t.query(api.messages.getSharedMessage, {
    share_token,
  });
  const fresh = (await w.stored())?.share_token;
  expect(fresh).not.toBe(LINK);
  expect(shared?.conversationShareToken).toBe(fresh);
});

test("unpinning a session that was never pinned leaves an expired link expired", async () => {
  const w = await world();
  w.at(8 * DAY);
  await w.as(w.ids.owner).mutation(api.conversationSharing.unpinFromProfile, {
    conversation_id: w.ids.conversation,
  });
  expect((await w.meta())?.share_token).toBeNull();
});

test("every conversation read hands out only a live token, and a summary reader gets none", async () => {
  const w = await world();
  const team = await w.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "share-link-expiry-team");
    const team = await rows.team();
    await rows.membership(w.ids.owner, team, { visibility: "summary" });
    await rows.membership(w.ids.viewer, team);
    await db.patch(w.ids.conversation, {
      team_id: team,
      is_private: false,
      team_visibility: "summary",
    });
    return team;
  });
  const read = (user: Id<"users">) =>
    w.as(user).query(api.conversationReads.getConversation, {
      conversation_id: w.ids.conversation,
    });
  expect((await read(w.ids.owner))?.share_token).toBe(LINK);
  expect(await read(w.ids.viewer)).not.toHaveProperty("share_token");
  w.at(8 * DAY);
  expect((await read(w.ids.owner))?.share_token).toBeUndefined();
  void team;
});

test("the public directory lists a published session only while its link is live", async () => {
  const w = await world();
  const publish = (conversation_id: Id<"conversations">, title: string) =>
    w.as(w.ids.owner).mutation(api.conversationSharing.publishToDirectory, {
      conversation_id,
      title,
    });
  await w.t.run(({ db }) =>
    db.patch(w.ids.worker, { profile_pinned_at: START }),
  );
  await publish(w.ids.worker, "Pinned");
  w.at(1);
  await publish(w.ids.conversation, "Published");
  const listed = () =>
    w.as(w.ids.viewer).query(api.conversationSharing.listPublicConversations, {
      limit: 1,
    });
  expect(await listed()).toMatchObject([
    { title: "Published", share_token: LINK },
  ]);
  w.at(8 * DAY);
  expect(await listed()).toMatchObject([
    { title: "Pinned", share_token: WORKER_LINK },
  ]);
});
