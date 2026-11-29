import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { ConvexError } from "convex/values";
import { useInboxStore } from "../../store/inboxStore";
import { applyDispatchFailure, makeDispatchBinding } from "../dispatch-binding";
import { DISPATCH_REFUSED } from "../session-commands";

const store = () => useInboxStore.getState();

function refusal(message: string) {
  const error = new ConvexError(message);
  error.message = `[Request ID: fake] Server Error\nUncaught ConvexError: ${message}`;
  return error;
}

function paint(id: string, op: "cancel" | "retry") {
  store().syncRecord("sessionCommands", id, {
    _id: id,
    kind: "careful-move",
    op,
    move_id: "move-1",
    conversation_id: "conversation-1",
    command: op === "cancel" ? "cancel_move" : "choose_move_destination",
    requested_at: Date.now(),
    executed_at: null,
    result: null,
    error: null,
  });
}

describe("careful move requests that settle outside their caller", () => {
  afterEach(() => store()._clearRuntimeBindings());

  it("a redriven cancel the server declines settles as not cancelled", async () => {
    paint("cancel-redrive", "cancel");
    const dispatch = makeDispatchBinding(async () => ({
      __syncAckV1: [],
      result: false,
    }));
    await dispatch(
      "cancelSessionMove",
      ["cancel-redrive", "conversation-1", "move-1"],
      {},
      undefined,
    );
    expect(store().sessionCommands["cancel-redrive"]).toMatchObject({
      result: "refused",
      error: expect.stringContaining("the move goes on"),
    });
  });

  it.each(["cancelSessionMove", "chooseSessionMoveDestination"])(
    "a %s the server refused after its retries ends with the refusal",
    (action) => {
      const err = spyOn(console, "error").mockImplementation(() => {});
      try {
        store()._setDispatch(async () => null);
        paint(
          `${action}-refused`,
          action === "cancelSessionMove" ? "cancel" : "retry",
        );
        applyDispatchFailure(
          action,
          refusal("The move record is missing or has changed"),
          [`${action}-refused`, "conversation-1", "move-1"],
        );
        expect(store().sessionCommands[`${action}-refused`]).toMatchObject({
          result: DISPATCH_REFUSED,
          error: expect.stringContaining("move record"),
        });
      } finally {
        err.mockRestore();
      }
    },
  );
});
