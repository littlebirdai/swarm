import { expect, test } from "bun:test";
import { scheduledJobs } from "../test-helpers/database.testkit";
import { setupRunLease, start } from "../test-helpers/run-lease.testkit";
import { internal } from "./_generated/api";
import { cancelQueuedMessagesOnKill } from "./pendingMessages";

test("a fenced kill whose scan stops before the held rows schedules the rest", async () => {
  const f = await setupRunLease();
  const held = await f.t.run(async ({ db }) => {
    await db.patch(f.message, { delivery_status: "delivery-started" });
    const row = {
      conversation_id: f.conversation,
      from_user_id: f.owner,
      owner_user_id: f.owner,
      content: "queued",
      created_at: start,
      retry_count: 0,
      delivery_protocol_version: 1,
      execution_epoch: 1,
      delivery_status: "pending" as const,
    };
    for (let n = 0; n < 299; n++)
      await db.insert("pending_messages", {
        ...row,
        status: "pending",
        client_id: `pending-${n}`,
        delivery_id: `pending-${n}`,
        conversation_sequence: n + 2,
      });
    return db.insert("pending_messages", {
      ...row,
      status: "held",
      client_id: "held",
      delivery_id: "held",
      conversation_sequence: 301,
    });
  });
  expect(
    await f.t.run((ctx) => cancelQueuedMessagesOnKill(ctx, f.conversation)),
  ).toBe(299);
  const jobs = await scheduledJobs(
    f.t,
    internal.pendingMessages.continueKillCancellation,
  );
  expect(jobs.map((job) => job.args)).toEqual([
    [{ conversation_id: f.conversation, cutoff_generation: 0 }],
  ]);
  expect(
    await f.t.mutation(
      internal.pendingMessages.continueKillCancellation,
      jobs[0].args[0],
    ),
  ).toEqual({ cancelled: 1 });
  expect(await f.t.run(({ db }) => db.get(held))).toMatchObject({
    status: "cancelled",
    delivery_status: "cancelled-by-supersession",
  });
  expect(await f.t.run(({ db }) => db.get(f.message))).toMatchObject({
    status: "pending",
    delivery_status: "delivery-started",
  });
});
