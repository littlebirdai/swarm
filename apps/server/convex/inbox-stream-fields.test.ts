import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { api } from "./_generated/api";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

async function fixture() {
  const t = serverTest();
  const { owner, conversation } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "inbox-stream-fields");
    const owner = await rows.user();
    const conversation = await rows.conversation(owner, {
      title: "Stream fields",
      started_at: Date.now(),
      updated_at: Date.now(),
      message_count: 0,
    });
    return { owner, conversation };
  });
  const client = asUser(t, owner);
  let uuid = 0;
  const post = async (
    role: "user" | "assistant",
    content: string,
    model?: string,
  ) => {
    await client.mutation(api.messages.addMessages, {
      conversation_id: conversation,
      messages: [
        {
          message_uuid: `msg-${++uuid}`,
          role,
          timestamp: Date.now() + uuid,
          content,
          ...(model ? { model } : {}),
        },
      ],
    });
    await t.finishAllScheduledFunctions(() => jest.runAllTimers());
  };
  const action = () =>
    t.run(async ({ db }) => {
      const rows = await db
        .query("sync_actions")
        .filter((q) => q.eq(q.field("entity_id"), String(conversation)))
        .collect();
      return rows.find((row) => row.scope_key === `user:${owner}`) ?? null;
    });
  return { post, action };
}

test("a new user prompt reaches the owner's log with its preview, and a streaming flush adds nothing", async () => {
  const f = await fixture();
  await f.post("user", "Plan the release notes");
  expect((await f.action())?.patch?.last_message_preview).toBe(
    "Plan the release notes",
  );
  expect((await f.action())?.patch).not.toHaveProperty("message_count");
  await f.post("assistant", "Working on it");
  const settled = await f.action();

  await f.post("assistant", "Still working");
  expect((await f.action())?.position).toBe(settled?.position);

  await f.post("user", "Now ship them");
  const next = await f.action();
  expect(next!.position).toBeGreaterThan(settled!.position);
  expect(next?.patch?.last_message_preview).toBe("Now ship them");
});

test("a model change reaches the owner's log, and a flush on the same model adds nothing", async () => {
  const f = await fixture();
  await f.post("assistant", "Hello", "claude-opus-5-5");
  expect((await f.action())?.patch?.model).toBe("claude-opus-5-5");
  await f.post("assistant", "Warming up", "claude-opus-5-5");
  const settled = await f.action();

  await f.post("assistant", "Still here", "claude-opus-5-5");
  expect((await f.action())?.position).toBe(settled?.position);

  await f.post("assistant", "Switched", "claude-sonnet-5-5");
  const next = await f.action();
  expect(next!.position).toBeGreaterThan(settled!.position);
  expect(next?.patch?.model).toBe("claude-sonnet-5-5");
});
