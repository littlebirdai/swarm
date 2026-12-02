import { expect, test } from "bun:test";
import { toConvexAgentType } from "@codecast/agent-clients/agentClients";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fenceOwnedConversation } from "../test-helpers/fenced-conversation.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { api } from "./_generated/api";
import { claimNextDeliveryInDb } from "./executionBindings";

const machine = "owned-delivery-machine";
const boot = "owned-delivery-boot";

for (const agent of ["claude", "codex", "grok"] as const) {
  test(`an owned ${agent} session takes a person's message on the fenced rail`, async () => {
    const t = serverTest();
    const { owner, conversation } = await t.run(async ({ db }) => {
      const rows = fixtureRows(db, `owned ${agent} delivery`);
      const owner = await rows.user();
      const conversation = await rows.conversation(owner, {
        agent_type: toConvexAgentType(agent),
        owner_device_id: machine,
        status: "active",
      });
      await fenceOwnedConversation(db, conversation, {
        agent,
        ownerDeviceId: machine,
        daemonBootId: boot,
      });
      return { owner, conversation };
    });

    await asUser(t, owner).mutation(api.pendingMessages.sendMessageToSession, {
      conversation_id: conversation,
      content: `hello ${agent}`,
      client_id: `${agent}-hello`,
    });

    const queued = await t.run(({ db }) =>
      db
        .query("pending_messages")
        .withIndex("by_conversation_client_id", (q) =>
          q
            .eq("conversation_id", conversation)
            .eq("client_id", `${agent}-hello`),
        )
        .unique(),
    );
    expect(queued).toMatchObject({
      content: `hello ${agent}`,
      delivery_id: `${agent}-hello`,
      execution_epoch: 1,
      conversation_sequence: 1,
    });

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
      message: { _id: queued!._id, content: `hello ${agent}` },
    });
  });
}
