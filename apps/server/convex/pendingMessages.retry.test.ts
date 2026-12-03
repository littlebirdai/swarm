import { describe, expect, test } from "bun:test";
import {
  retryPendingMessageForUser,
  cancelPendingMessageForUser,
} from "./pendingMessages";
import { makeFakeDb } from "./testDb";
import { dispatch } from "./dispatch";

function world(status = "undeliverable", message = {}, conversation = {}) {
  return {
    db: makeFakeDb({
      conversations: [
        {
          _id: "conv",
          user_id: "owner",
          agent_type: "codecast",
          has_pending_messages: false,
          ...conversation,
        },
      ],
      pending_messages: [
        {
          _id: "msg",
          conversation_id: "conv",
          from_user_id: "sender",
          owner_user_id: "owner",
          client_id: "client",
          content: "original",
          image_storage_ids: ["image"],
          status,
          retry_count: 12,
          ...message,
        },
      ],
    }),
    scheduler: { runAfter: async () => "scheduled" },
  };
}

describe("explicit message retry", () => {
  test("the owner can retry a server-backed message by its exact id", async () => {
    expect(
      await retryPendingMessageForUser(
        world("failed"),
        "owner" as any,
        "conv" as any,
        { messageId: "msg" },
      ),
    ).toBe("pending");
  });

  for (const status of ["injected", "delivered", "cancelled"]) {
    test(`preserves ${status} without risking another delivery`, async () => {
      const ctx = world(status);
      expect(
        await retryPendingMessageForUser(ctx, "owner" as any, "conv" as any, {
          messageId: "msg",
        }),
      ).toBe(status);
      expect(ctx.db._patched).toHaveLength(0);
    });
  }

  test("never retries a different message in the conversation", async () => {
    const ctx = world();
    expect(
      await retryPendingMessageForUser(ctx, "owner" as any, "conv" as any, {
        clientId: "other",
      }),
    ).toBe("not_found");
    expect(ctx.db._patched).toHaveLength(0);
  });

  test("rejects unrelated users and mismatched conversation ids", async () => {
    await expect(
      retryPendingMessageForUser(world(), "stranger" as any, "conv" as any, {
        messageId: "msg",
      }),
    ).rejects.toThrow("Unauthorized");
    await expect(
      retryPendingMessageForUser(world(), "owner" as any, "other" as any, {
        messageId: "msg",
      }),
    ).rejects.toThrow("conversation");
  });

  for (const [message, conversation] of [
    [{}, { agent_type: "claude_code", execution_protocol_state: "fenced" }],
    [{}, { pending_api_error_kind: "safety" }],
    [{ kill_generation: 0 }, { pending_kill_generation: 1 }],
  ]) {
    test(`preserves delivery barriers ${JSON.stringify({ message, conversation })}`, async () => {
      const ctx = world("undeliverable", message, conversation);
      await expect(
        retryPendingMessageForUser(ctx, "owner" as any, "conv" as any, {
          messageId: "msg",
        }),
      ).rejects.toThrow();
      expect(ctx.db._patched).toHaveLength(0);
    });
  }
});

describe("explicit message cancel", () => {
  test("the sender can stop a queued message by client id", async () => {
    const ctx = world("pending", {}, { has_pending_messages: true });
    expect(
      await (dispatch as any)._handler(
        {
          ...ctx,
          auth: {
            getUserIdentity: async () => ({ subject: "sender|session" }),
          },
        },
        {
          action: "cancelPendingMessage",
          args: ["conv", { clientId: "client" }],
        },
      ),
    ).toBe("cancelled");
    expect(await ctx.db.get("msg")).toMatchObject({ status: "cancelled" });
    expect((await ctx.db.get("conv")).has_pending_messages).toBe(false);
  });

  test("the owner can cancel a server-backed message by its exact id", async () => {
    expect(
      await cancelPendingMessageForUser(
        world("failed"),
        "owner" as any,
        "conv" as any,
        { messageId: "msg" },
      ),
    ).toBe("cancelled");
  });

  test("a delivered message is left alone", async () => {
    const ctx = world("delivered");
    expect(
      await cancelPendingMessageForUser(ctx, "owner" as any, "conv" as any, {
        messageId: "msg",
      }),
    ).toBe("delivered");
    expect(ctx.db._patched).toHaveLength(0);
  });

  test("a second cancel is a no-op", async () => {
    const ctx = world("cancelled");
    expect(
      await cancelPendingMessageForUser(ctx, "owner" as any, "conv" as any, {
        messageId: "msg",
      }),
    ).toBe("cancelled");
    expect(ctx.db._patched).toHaveLength(0);
  });

  test("never cancels a different message in the conversation", async () => {
    const ctx = world("pending");
    expect(
      await cancelPendingMessageForUser(ctx, "owner" as any, "conv" as any, {
        clientId: "other",
      }),
    ).toBe("not_found");
    expect(ctx.db._patched).toHaveLength(0);
  });

  test("rejects unrelated users and mismatched conversation ids", async () => {
    await expect(
      cancelPendingMessageForUser(
        world("pending"),
        "stranger" as any,
        "conv" as any,
        { messageId: "msg" },
      ),
    ).rejects.toThrow("Unauthorized");
    await expect(
      cancelPendingMessageForUser(
        world("pending"),
        "owner" as any,
        "other" as any,
        { messageId: "msg" },
      ),
    ).rejects.toThrow("conversation");
  });

  test("cancels an unstarted fenced delivery so the bubble can disappear", async () => {
    const ctx = world("pending", {
      delivery_protocol_version: 2,
      delivery_status: "pending",
    });
    expect(
      await cancelPendingMessageForUser(ctx, "owner" as any, "conv" as any, {
        messageId: "msg",
      }),
    ).toBe("cancelled");
    expect(await ctx.db.get("msg")).toMatchObject({
      status: "cancelled",
      delivery_status: "cancelled-by-supersession",
    });
  });

  test("refuses a fenced delivery that has already started", async () => {
    const ctx = world("pending", {
      delivery_protocol_version: 2,
      delivery_status: "delivery-started",
    });
    await expect(
      cancelPendingMessageForUser(ctx, "owner" as any, "conv" as any, {
        messageId: "msg",
      }),
    ).rejects.toThrow("already being delivered");
    expect(ctx.db._patched).toHaveLength(0);
  });
});
