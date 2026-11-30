import { expect, test } from "bun:test";
import { api } from "./_generated/api";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

test("the share link lookup tells a signed-out caller nothing, and a signed-in one where to go", async () => {
  const t = serverTest();
  const { viewer, conversation } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "share-link-sign-in");
    const owner = await rows.user({ name: "Owner" });
    const viewer = await rows.user({ name: "Viewer" });
    const conversation = await rows.conversation(owner, {
      share_token: "sign-in-link",
      share_token_at: Date.now(),
      title: "Private title",
    });
    return { viewer, conversation };
  });
  const lookup = { share_token: "sign-in-link" };
  expect(
    await t.query(api.conversationSharing.getSharedConversationMeta, lookup),
  ).toBeNull();
  expect(
    await asUser(t, viewer).query(
      api.conversationSharing.getSharedConversationMeta,
      lookup,
    ),
  ).toMatchObject({ conversation_id: conversation, title: "Private title" });
});
