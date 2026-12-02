import { expect, setSystemTime, test } from "bun:test";
import type { FunctionArgs } from "convex/server";
import {
  requireFixtureHandler,
  scheduledJobs,
  serverTest,
} from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import type { QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  planStuckMessages,
  STUCK_MESSAGE_RUN_BUDGET_MS,
  STUCK_MESSAGES_PER_PAGE,
} from "./pendingMessages";
import { allModules } from "./testModules.testkit";

function fixture(modules = allModules) {
  const t = serverTest(
    { documentsRead: 1 + STUCK_MESSAGES_PER_PAGE * 2 },
    modules,
  );
  const now = Date.now();
  return { t, now };
}

async function seedConversations(
  t: ReturnType<typeof serverTest>,
  now: number,
  agentTypes: NonNullable<Doc<"conversations">["agent_type"]>[],
  createdAt: number,
  seed = "stuck hosted input",
) {
  return t.run(async ({ db }) => {
    const rows = fixtureRows(db, seed);
    const owner = await db.insert("users", { name: "Owner" });
    const seeded: {
      conversation: Id<"conversations">;
      message: Id<"pending_messages">;
    }[] = [];
    for (const agent_type of agentTypes) {
      const conversation = await rows.conversation(owner, {
        started_at: now,
        updated_at: now,
        agent_type,
        status: "active",
      });
      const message = await db.insert("pending_messages", {
        conversation_id: conversation,
        from_user_id: owner,
        status: "pending",
        created_at: createdAt,
        content: "Waiting for a turn",
        retry_count: 0,
      });
      seeded.push({ conversation, message });
    }
    return seeded;
  });
}

const wakes = async (t: ReturnType<typeof serverTest>) =>
  (await scheduledJobs(t, internal.assistant.entry.wake)).map(
    (job: any) => job.args[0].conversation_id,
  );

test("the sweep wakes a hosted conversation with stale input and leaves daemon input alone", async () => {
  const { t, now } = fixture();
  const [hosted, daemon] = await seedConversations(
    t,
    now,
    ["codecast", "claude_code"],
    now - 10 * 60_000,
  );
  await t.action(internal.pendingMessages.retryStuckMessages, {});
  expect(await wakes(t)).toEqual([hosted.conversation]);
  expect(await t.run(({ db }) => db.get(daemon.message))).toMatchObject({
    status: "pending",
    retry_count: 0,
  });
});

test("fresh hosted input waits for the wake that queued it", async () => {
  const { t, now } = fixture();
  await seedConversations(t, now, ["codecast"], now - 30_000);
  await t.action(internal.pendingMessages.retryStuckMessages, {});
  expect(await wakes(t)).toEqual([]);
});

test("the paged sweep reaches hosted input behind a page of daemon input", async () => {
  const { t, now } = fixture();
  const old = now - 7 * 24 * 60 * 60_000;
  await seedConversations(
    t,
    now,
    Array.from({ length: STUCK_MESSAGES_PER_PAGE }, () => "claude_code"),
    old,
  );
  const [hosted] = await seedConversations(
    t,
    now,
    ["codecast"],
    old + 1,
    "stuck hosted input behind a page",
  );
  await t.action(internal.pendingMessages.retryStuckMessages, {});
  expect(await wakes(t)).toEqual([hosted.conversation]);
});

test("checkpoints the current page and stops starting pages at the action deadline", async () => {
  let planned = 0;
  const { t, now } = fixture({
    ...allModules,
    "./pendingMessages.ts": async () => ({
      ...(await import("./pendingMessages")),
      planStuckMessages: Object.assign(() => {}, planStuckMessages, {
        _handler: async (
          ctx: QueryCtx,
          args: FunctionArgs<typeof internal.pendingMessages.planStuckMessages>,
        ) => {
          const page: unknown = await requireFixtureHandler(planStuckMessages)(
            ctx,
            args,
          );
          planned++;
          setSystemTime(args.now + STUCK_MESSAGE_RUN_BUDGET_MS);
          return page;
        },
      }),
    }),
  });
  try {
    setSystemTime(now);
    const created = now - 7 * 24 * 60 * 60_000;
    await t.run(async ({ db }) => {
      const rows = fixtureRows(db, "stuck messages 8");
      const owner = await db.insert("users", { name: "Owner" });
      const conversation = await rows.conversation(owner, {
        started_at: now,
        updated_at: now,
        session_id: "offline",
        agent_type: "claude_code",
        status: "active",
      });
      for (let i = 0; i <= STUCK_MESSAGES_PER_PAGE; i++) {
        await db.insert("pending_messages", {
          conversation_id: conversation,
          from_user_id: owner,
          status: "pending",
          created_at: created + i,
          content: "Waiting for a daemon",
          retry_count: 0,
        });
      }
    });
    await t.action(internal.pendingMessages.retryStuckMessages, {});
    expect(planned).toBe(1);
    expect(
      await t.run(({ db }) => db.query("pending_message_sweep_state").first()),
    ).toMatchObject({
      cursor: { createdAt: created + STUCK_MESSAGES_PER_PAGE - 1 },
    });
  } finally {
    setSystemTime();
  }
});
