import { expect, test } from "bun:test";
import schema from "./schema";
import { makeFakeDb, schemaIndexes } from "./testDb";
import { listPending, sendGuestSuggestionFor } from "./guestSuggestions";

const run = (fn: any) => fn._handler ?? fn.handler;

function world() {
  let clock = 1_000_000;
  const db = makeFakeDb(
    {
      users: [{ _id: "uRiley", name: "Riley", active_team_id: "t1" }],
      teams: [{ _id: "t1", name: "T" }],
      team_memberships: [
        {
          _id: "m1",
          user_id: "uRiley",
          team_id: "t1",
          role: "member",
          visibility: "full",
        },
      ],
      conversations: [
        {
          _id: "c1",
          user_id: "uRiley",
          team_id: "t1",
          short_id: "jxriley",
          session_id: "s1",
          title: "Fix the build",
          is_private: false,
          status: "active",
        },
      ],
      user_presence: [],
      devices: [],
      messages: [],
      guest_suggestions: [],
      pending_messages: [],
      pending_permissions: [],
      managed_sessions: [],
      session_owners: [],
      notifications: [],
      entity_subscriptions: [],
      authority_events: [],
      session_participants: [],
      share_redemptions: [],
    },
    { indexes: schemaIndexes(schema as any), creationTime: () => ++clock },
  );
  const as = (userId: string) => ({
    db,
    auth: {
      getUserIdentity: async () => ({
        subject: `${userId}|s`,
        tokenIdentifier: userId,
      }),
    },
    scheduler: { runAfter: async () => {} },
  });
  return { db, as };
}

test("a suggestion left by an anonymous guest neither lists nor sends", async () => {
  const w = world();
  const id = await w.db.insert("guest_suggestions", {
    conversation_id: "c1",
    guest_name: "Visitor",
    body: "an anonymous idea",
    status: "pending",
    created_at: Date.now(),
  });
  expect(
    await run(listPending)(w.as("uRiley"), { conversation_id: "c1" }),
  ).toEqual([]);
  const sent = await sendGuestSuggestionFor(
    w.as("uRiley") as any,
    "uRiley" as any,
    String(id),
  );
  expect(sent.status).toBe("closed");
  expect(await w.db.query("pending_messages").collect()).toEqual([]);
});
