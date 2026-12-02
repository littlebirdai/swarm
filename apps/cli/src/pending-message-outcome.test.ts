import { expect, test } from "bun:test";
import { pendingMessageOutcome } from "./pending-message-outcome.js";

const at = (status: string) => ({
  getPendingMessageStatus: async () => status,
});

test("a failed or undeliverable message is stalled and a pending one is open", async () => {
  expect(await pendingMessageOutcome(at("undeliverable"), "m")).toBe("stalled");
  expect(await pendingMessageOutcome(at("failed"), "m")).toBe("stalled");
  expect(await pendingMessageOutcome(at("injected"), "m")).toBe("open");
  expect(await pendingMessageOutcome(at("pending"), "m")).toBe("open");
});

test("a delivered, cancelled or deleted message is final", async () => {
  expect(await pendingMessageOutcome(at("delivered"), "m")).toBe("delivered");
  expect(await pendingMessageOutcome(at("cancelled"), "m")).toBe("cancelled");
  expect(
    await pendingMessageOutcome(
      {
        getPendingMessageStatus: async () => {
          throw new Error("Message not found");
        },
      },
      "m",
    ),
  ).toBe("delivered");
});

test("a failed lookup throws", async () => {
  await expect(
    pendingMessageOutcome(
      {
        getPendingMessageStatus: async () => {
          throw new Error("offline");
        },
      },
      "m",
    ),
  ).rejects.toThrow("offline");
});
