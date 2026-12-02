import { expect, test } from "bun:test";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fenceOwnedConversation } from "../test-helpers/fenced-conversation.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { api, internal } from "./_generated/api";
import { claimNextDeliveryInDb } from "./executionBindings";
import { executionHead } from "./lib/execution-binding.state";
import {
  cancelPendingMessageForUser,
  cancelUndeliveredMessage,
  patchPendingMessageStatus,
} from "./pendingMessages";

const machine = "cancel-echo-machine";
const boot = "cancel-echo-boot";

async function seedFencedTwoMessages(seed: string) {
  const t = serverTest();
  const now = Date.now();
  const { owner, conversation } = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, seed);
    const owner = await rows.user();
    const conversation = await rows.conversation(owner, {
      agent_type: "claude_code",
      owner_device_id: machine,
      status: "active",
    });
    await fenceOwnedConversation(db, conversation, {
      agent: "claude",
      ownerDeviceId: machine,
      daemonBootId: boot,
    });
    return { owner, conversation };
  });

  await asUser(t, owner).mutation(api.pendingMessages.sendMessageToSession, {
    conversation_id: conversation,
    content: "first-turn",
    client_id: `${seed}-1`,
  });
  await asUser(t, owner).mutation(api.pendingMessages.sendMessageToSession, {
    conversation_id: conversation,
    content: "second-turn",
    client_id: `${seed}-2`,
  });

  const rows = await t.run(({ db }) =>
    db
      .query("pending_messages")
      .withIndex("by_conversation_sequence", (q) =>
        q.eq("conversation_id", conversation),
      )
      .collect(),
  );
  const first = rows.find((r) => r.conversation_sequence === 1)!;
  const second = rows.find((r) => r.conversation_sequence === 2)!;
  return { t, now, owner, conversation, first: first._id, second: second._id };
}

test("cancelling the head fenced message advances next_nonterminal_sequence so the next message can be claimed", async () => {
  const { t, owner, conversation, first, second } = await seedFencedTwoMessages(
    "cancel-fenced-head-user",
  );
  const result = await t.run((ctx) =>
    cancelPendingMessageForUser(ctx, owner, conversation, { messageId: first }),
  );
  expect(result).toBe("cancelled");
  const head = await t.run((ctx) => executionHead(ctx, conversation));
  expect(head?.next_nonterminal_sequence).toBe(2);

  const claim = await t.run((ctx) =>
    claimNextDeliveryInDb(ctx, owner, {
      conversationId: conversation,
      executionEpoch: 1,
      configurationRevision: 1,
      ownerDeviceId: machine,
      daemonBootId: boot,
      runtimeId: `fenced-runtime-${conversation}`,
      now: Date.now(),
    }),
  );
  expect(claim).toMatchObject({
    message: { _id: second, content: "second-turn" },
  });
});

test("bulk cancelOldPendingMessages advances next_nonterminal_sequence for fenced rows", async () => {
  const { t, now, owner, conversation, first, second } =
    await seedFencedTwoMessages("cancel-fenced-head-bulk");
  await t.run(({ db }) => db.patch(first, { created_at: now - 60_000 }));
  const res = await t.mutation(
    internal.pendingMessages.cancelOldPendingMessages,
    { older_than_ms: 30_000 },
  );
  expect(res.cancelled).toBe(1);
  const head = await t.run((ctx) => executionHead(ctx, conversation));
  expect(head?.next_nonterminal_sequence).toBe(2);

  const claim = await t.run((ctx) =>
    claimNextDeliveryInDb(ctx, owner, {
      conversationId: conversation,
      executionEpoch: 1,
      configurationRevision: 1,
      ownerDeviceId: machine,
      daemonBootId: boot,
      runtimeId: `fenced-runtime-${conversation}`,
      now: Date.now(),
    }),
  );
  expect(claim).toMatchObject({
    message: { _id: second, content: "second-turn" },
  });
});

test("cancelUndeliveredMessage does not overwrite terminal delivery_status values", async () => {
  const { t, now, owner, conversation } = await seedFencedTwoMessages(
    "cancel-terminal-delivery",
  );
  const deliveredId = await t.run(({ db }) =>
    db.insert("pending_messages", {
      conversation_id: conversation,
      from_user_id: owner,
      status: "pending",
      created_at: now,
      content: "already delivered",
      retry_count: 0,
      delivery_protocol_version: 2,
      delivery_id: "del-term",
      conversation_sequence: 9,
      execution_epoch: 1,
      delivery_status: "delivered",
    }),
  );
  const outcome = await t.run(async (ctx) => {
    const row = (await ctx.db.get(deliveredId))!;
    return cancelUndeliveredMessage(ctx, row);
  });
  expect(outcome).toBe("delivered");
  expect((await t.run(({ db }) => db.get(deliveredId)))?.delivery_status).toBe(
    "delivered",
  );
});

test("patchPendingMessageStatus refuses transcript echo delivery for held rows and unallocated rows on fenced conversations", async () => {
  const { t, now, owner, conversation } =
    await seedFencedTwoMessages("echo-guard-fenced");
  const { heldId, unallocatedPendingId } = await t.run(async ({ db }) => ({
    heldId: await db.insert("pending_messages", {
      conversation_id: conversation,
      from_user_id: owner,
      status: "held",
      queued: true,
      created_at: now,
      content: "continue",
      retry_count: 0,
    }),
    unallocatedPendingId: await db.insert("pending_messages", {
      conversation_id: conversation,
      from_user_id: owner,
      status: "pending",
      queued: true,
      created_at: now,
      content: "continue",
      retry_count: 0,
    }),
  }));

  expect(
    await t.run(async (ctx) =>
      patchPendingMessageStatus(ctx, (await ctx.db.get(heldId))!, {
        status: "delivered",
        delivered_at: now,
      }),
    ),
  ).toBe(false);
  expect(
    await t.run(async (ctx) =>
      patchPendingMessageStatus(
        ctx,
        (await ctx.db.get(unallocatedPendingId))!,
        { status: "delivered", delivered_at: now },
      ),
    ),
  ).toBe(false);
  expect((await t.run(({ db }) => db.get(heldId)))?.status).toBe("held");
  expect((await t.run(({ db }) => db.get(unallocatedPendingId)))?.status).toBe(
    "pending",
  );

  expect(
    await t.run(async (ctx) =>
      patchPendingMessageStatus(ctx, (await ctx.db.get(heldId))!, {
        status: "cancelled",
      }),
    ),
  ).toBe(true);
  expect((await t.run(({ db }) => db.get(heldId)))?.status).toBe("cancelled");
});
