import { expect, test } from "bun:test";
import { api } from "./_generated/api";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

test("task comment batches return only readable threads with the session author and stamp", async () => {
  const t = serverTest();
  const seed = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "task comments by ids");
    const owner = await rows.user();
    const viewer = await rows.user();
    const team = await rows.team();
    await rows.membership(owner, team);
    await rows.membership(viewer, team);
    const conversation = await rows.conversation(viewer, { title: "Reviewer" });
    const task = await rows.task(owner, {
      team_id: team,
      workspace: `team:${team}`,
      last_comment_at: 25,
    });
    const empty = await rows.task(viewer, { workspace: `user:${viewer}` });
    const hidden = await rows.task(owner, { workspace: `user:${owner}` });
    const comment = await db.insert("task_comments", {
      task_id: task,
      author: "agent",
      text: "Problem note",
      conversation_id: conversation,
      comment_type: "note",
      created_at: 25,
    });
    return { viewer, conversation, task, empty, hidden, comment };
  });
  const args = {
    ids: [seed.task, seed.empty, seed.hidden, seed.task, "missing"],
  };
  expect(await t.query(api.taskReads.webGetCommentsByIds, args)).toEqual({
    status: "unauthenticated",
  });
  const client = asUser(t, seed.viewer);
  const result = await client.query(api.taskReads.webGetCommentsByIds, args);
  expect(result).toEqual({
    status: "ok",
    items: [
      {
        _id: seed.task,
        last_comment_at: 25,
        comments: [
          expect.objectContaining({
            _id: seed.comment,
            text: "Problem note",
            session_info: expect.objectContaining({
              _id: seed.conversation,
              title: "Reviewer",
            }),
          }),
        ],
      },
      { _id: seed.empty, last_comment_at: 0, comments: [] },
    ],
  });
  const thin = await client.query(api.taskWebList.webGetByIds, {
    ids: [seed.task],
  });
  expect(thin.status).toBe("ok");
  expect(thin.items?.[0]?._id).toBe(seed.task);
  expect(thin.items?.[0]).not.toHaveProperty("comments");
});
