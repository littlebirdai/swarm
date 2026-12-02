import { afterEach, beforeEach, expect, test } from "bun:test";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { api } from "./_generated/api";
import * as docSync from "./docSync";
import { commentAnchorKey } from "./lib/docPresenceHub";

const key = Buffer.alloc(32, 77).toString("base64url");
const env = {
  RELAY_HMAC_KEY: process.env.RELAY_HMAC_KEY,
  RELAY_AUDIENCE: process.env.RELAY_AUDIENCE,
};

beforeEach(() => {
  process.env.RELAY_HMAC_KEY = key;
  process.env.RELAY_AUDIENCE = "cell-A";
});

afterEach(() => {
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const hub = (id: string) => ({ kind: "session" as const, id });
const grantsOf = (token: string) =>
  JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"))
    .grants;

async function world() {
  const t = serverTest();
  const ids = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "relay-doc-presence");
    const owner = await rows.user({ name: "Owner" });
    const teammate = await rows.user({ name: "Teammate" });
    const guest = await rows.user({ name: "Guest" });
    const stranger = await rows.user({ name: "Stranger" });
    const team = await rows.team();
    await rows.membership(owner, team, { visibility: "full" });
    await rows.membership(teammate, team, { visibility: "full" });
    const teamDoc = await rows.doc(owner, {
      team_id: team,
      workspace: `team:${team}`,
    });
    const privateDoc = await rows.doc(owner, { workspace: `user:${owner}` });
    const conversation = await rows.conversation(owner, {
      team_id: team,
      team_visibility: "private",
      share_token: "doc-presence-share",
    });
    return {
      owner,
      teammate,
      guest,
      stranger,
      teamDoc,
      privateDoc,
      conversation,
    };
  });
  await asUser(t, ids.guest).mutation(
    api.conversationSharing.redeemShareToken,
    { share_token: "doc-presence-share" },
  );
  return { t, ...ids };
}

test("a doc editor hub needs access to the doc, and carries only presence and editor cursors", async () => {
  const w = await world();
  const as = (user: typeof w.owner) => asUser(w.t, user);
  expect(
    await as(w.teammate).query(api.relayGrants.docPresenceTarget, {
      doc_id: w.teamDoc,
    }),
  ).toEqual({ viewer: w.teammate, hub: `doc:${w.teamDoc}`, tier: "member" });
  expect(
    await as(w.teammate).query(api.relayGrants.docPresenceTarget, {
      doc_id: w.privateDoc,
    }),
  ).toBeNull();

  const granted = await as(w.teammate).mutation(api.relayGrants.mint, {
    hubs: [hub(`doc:${w.teamDoc}`), hub(`doc:${w.privateDoc}`)],
  });
  expect(granted).toMatchObject({
    status: "ok",
    ttl_ms: 60_000,
    omitted: [{ id: `doc:${w.privateDoc}`, reason: "inaccessible" }],
  });
  if (granted.status !== "ok") throw new Error("expected a grant");
  expect(grantsOf(granted.token)).toEqual([
    {
      kind: "session",
      id: `doc:${w.teamDoc}`,
      publish: ["presence", "draft_cursor"],
    },
  ]);

  expect(
    await as(w.stranger).mutation(api.relayGrants.mint, {
      hubs: [hub(`doc:${w.teamDoc}`)],
    }),
  ).toEqual({
    status: "denied",
    omitted: [{ id: `doc:${w.teamDoc}`, reason: "inaccessible" }],
  });
});

test("forged doc and comment hub ids get no grant", async () => {
  const w = await world();
  const forged = [
    `doc:${w.conversation}`,
    `comment:${w.teamDoc}`,
    `comment:${w.conversation}:`,
    `comment:${w.conversation}:BAD`,
    `comment:${w.conversation}:abc:def`,
    "doc:not-an-id",
  ];
  expect(
    await asUser(w.t, w.owner).mutation(api.relayGrants.mint, {
      hubs: forged.map(hub),
    }),
  ).toEqual({
    status: "denied",
    omitted: forged.map((id) => ({ id, reason: "inaccessible" })),
  });
});

test("a comment hub follows the conversation's access ladder and hashes the thread anchor", async () => {
  const w = await world();
  const anchor = "file:src/app.ts:12";
  const docId = `comment:${w.conversation}:${anchor}`;
  const expected = `comment:${w.conversation}:${commentAnchorKey(anchor)}`;
  expect(
    await asUser(w.t, w.guest).query(api.relayGrants.docPresenceTarget, {
      doc_id: docId,
    }),
  ).toEqual({ viewer: w.guest, hub: expected, tier: "shared" });
  expect(
    await asUser(w.t, w.teammate).query(api.relayGrants.docPresenceTarget, {
      doc_id: docId,
    }),
  ).toBeNull();

  const guestGrant = await asUser(w.t, w.guest).mutation(api.relayGrants.mint, {
    hubs: [hub(expected)],
  });
  expect(guestGrant).toMatchObject({ status: "ok", ttl_ms: 15_000 });
  if (guestGrant.status !== "ok") throw new Error("expected a grant");
  expect(grantsOf(guestGrant.token)).toEqual([
    { kind: "session", id: expected, publish: ["presence", "draft_preview"] },
  ]);
  expect(
    await asUser(w.t, w.stranger).mutation(api.relayGrants.mint, {
      hubs: [hub(expected)],
    }),
  ).toMatchObject({ status: "denied" });
});

test("hub identities and send rights name only people with access", async () => {
  const w = await world();
  const people = [w.owner, w.teammate, w.guest, w.stranger];
  expect(
    await asUser(w.t, w.owner).query(api.relayGrants.docPresenceIdentities, {
      hub: `doc:${w.teamDoc}`,
      user_ids: people,
    }),
  ).toEqual([
    expect.objectContaining({ user_id: w.owner, user_name: "Owner" }),
    expect.objectContaining({ user_id: w.teammate, user_name: "Teammate" }),
  ]);
  expect(
    await asUser(w.t, w.stranger).query(api.relayGrants.docPresenceIdentities, {
      hub: `doc:${w.teamDoc}`,
      user_ids: people,
    }),
  ).toEqual([]);
  expect(
    await asUser(w.t, w.stranger).query(api.relayGrants.viewerSendRights, {
      conversation_id: w.conversation,
      user_ids: people,
    }),
  ).toEqual([]);
});

test("a guest cannot probe people who are not present on a comment or viewer hub", async () => {
  const w = await world();
  const people = [w.owner, w.guest];
  const comment = `comment:${w.conversation}`;
  const probe = () =>
    Promise.all([
      asUser(w.t, w.guest).query(api.relayGrants.docPresenceIdentities, {
        hub: comment,
        user_ids: people,
      }),
      asUser(w.t, w.guest).query(api.relayGrants.viewerSendRights, {
        conversation_id: w.conversation,
        user_ids: people,
      }),
    ]);
  await asUser(w.t, w.guest).mutation(api.relayGrants.mint, {
    hubs: [hub(comment)],
  });
  const [absentIdentities, absentRights] = await probe();
  expect(absentIdentities.map((row) => row.user_id)).toEqual([w.guest]);
  expect(absentRights).toEqual([
    { user_id: w.guest, can_send: expect.any(Boolean) },
  ]);

  await asUser(w.t, w.owner).mutation(api.relayGrants.mint, {
    hubs: [hub(`viewer:${w.conversation}`)],
  });
  const [identities, rights] = await probe();
  expect(identities.map((row) => row.user_id)).toEqual(people);
  expect(rights).toEqual([
    { user_id: w.owner, can_send: true },
    { user_id: w.guest, can_send: expect.any(Boolean) },
  ]);
});

test("a read-only guest gets no draft claim right on the viewer hub", async () => {
  const w = await world();
  const guestGrant = await asUser(w.t, w.guest).mutation(api.relayGrants.mint, {
    hubs: [hub(`viewer:${w.conversation}`)],
  });
  if (guestGrant.status !== "ok") throw new Error("expected a grant");
  expect(grantsOf(guestGrant.token)[0].publish).not.toContain("draft_claim");
  const ownerGrant = await asUser(w.t, w.owner).mutation(api.relayGrants.mint, {
    hubs: [hub(`viewer:${w.conversation}`)],
  });
  if (ownerGrant.status !== "ok") throw new Error("expected a grant");
  expect(grantsOf(ownerGrant.token)[0].publish).toContain("draft_claim");
});

test("doc presence has no Convex endpoint and a mint writes only the rate limit and the comment grant row", async () => {
  const w = await world();
  for (const name of [
    "updatePresence",
    "removePresence",
    "getPresence",
    "claimDrafts",
  ])
    expect(name in docSync).toBe(false);
  const metrics = await asUser(w.t, w.owner).mutation(async (ctx) => {
    await ctx.runMutation(api.relayGrants.mint, {
      hubs: [hub(`doc:${w.teamDoc}`), hub(`comment:${w.conversation}`)],
    });
    return ctx.meta.getTransactionMetrics();
  });
  expect(metrics.documentsWritten.used).toBeLessThanOrEqual(2);
  expect(
    (await w.t.run(({ db }) => db.query("relay_viewer_grants").collect())).map(
      ({ conversation_id }) => conversation_id,
    ),
  ).toEqual([w.conversation]);
});
