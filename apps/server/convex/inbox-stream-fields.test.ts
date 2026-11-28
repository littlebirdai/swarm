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
  type Message = {
    message_uuid: string;
    role: "user" | "assistant";
    timestamp: number;
    content: string;
    model?: string;
  };
  const message = (
    role: "user" | "assistant",
    content: string,
    model?: string,
  ): Message => ({
    message_uuid: `msg-${++uuid}`,
    role,
    timestamp: Date.now() + uuid,
    content,
    ...(model ? { model } : {}),
  });
  const send = async (messages: Message[]) => {
    await client.mutation(api.messages.addMessages, {
      conversation_id: conversation,
      messages,
    });
    await t.finishAllScheduledFunctions(() => jest.runAllTimers());
  };
  const postOne = async (role: "user" | "assistant", content: string) => {
    const sent = message(role, content);
    await client.mutation(api.messages.addMessage, {
      conversation_id: conversation,
      message_uuid: sent.message_uuid,
      role,
      content,
      timestamp: sent.timestamp,
    });
    await t.finishAllScheduledFunctions(() => jest.runAllTimers());
  };
  const post = async (
    role: "user" | "assistant",
    content: string,
    model?: string,
  ) => {
    const sent = message(role, content, model);
    await send([sent]);
    return sent;
  };
  const action = () =>
    t.run(async ({ db }) => {
      const rows = await db
        .query("sync_actions")
        .filter((q) => q.eq(q.field("entity_id"), String(conversation)))
        .collect();
      return rows.find((row) => row.scope_key === `user:${owner}`) ?? null;
    });
  return { post, postOne, send, message, action };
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

test("a retry batch that repeats a synced prompt next to a new reply adds nothing", async () => {
  const f = await fixture();
  const prompt = await f.post("user", "Plan the release notes");
  await f.post("assistant", "Working on it");
  const settled = await f.action();

  await f.send([prompt, f.message("assistant", "Here is the plan")]);
  expect((await f.action())?.position).toBe(settled?.position);
});

test("the same prompt sent again adds nothing", async () => {
  for (const path of ["batch", "single"] as const) {
    const f = await fixture();
    const post = path === "batch" ? f.post : f.postOne;
    await post("user", "Run the tests");
    await post("assistant", "Running");
    const settled = await f.action();

    await post("user", "Run the tests");
    expect((await f.action())?.position).toBe(settled?.position);
  }
});

test("an image-only prompt keeps the last text preview", async () => {
  for (const path of ["batch", "single"] as const) {
    const f = await fixture();
    const post = path === "batch" ? f.post : f.postOne;
    await post("user", "Look at this screen");
    await post("assistant", "Sure");
    const settled = await f.action();

    await post("user", "[Image: screenshot.png]");
    const next = await f.action();
    expect(next?.position).toBe(settled?.position);
    expect(next?.patch?.last_message_preview).toBe("Look at this screen");
  }
});
