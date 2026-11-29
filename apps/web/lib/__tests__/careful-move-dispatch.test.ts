import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { ConvexError } from "convex/values";
import { useInboxStore } from "../../store/inboxStore";
import { applyDispatchFailure, makeDispatchBinding } from "../dispatch-binding";
import { awaitingResult } from "../../hooks/useSessionCommands";
import { DISPATCH_REFUSED, deviceMoveStatusOf } from "../session-commands";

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

describe("a move of a fenced session that the move status owns", () => {
  afterEach(() => store()._clearRuntimeBindings());

  it("records its move on the gesture, so no daemon timeout or result poll follows it", async () => {
    store().syncRecord("sessionCommands", "move-gesture", {
      _id: "move-gesture",
      kind: "move",
      command: "resume_session",
      conversation_id: "conversation-1",
      to_device_id: "studio",
      requested_at: Date.now(),
      executed_at: null,
      result: null,
      error: null,
    });
    expect(awaitingResult(store().sessionCommands["move-gesture"])).toBe(true);
    const dispatch = makeDispatchBinding(async () => ({
      __syncAckV1: [],
      result: { ok: true, command_id: null, move_id: "move-1" },
    }));
    await dispatch(
      "moveSessionToDevice",
      ["move-gesture", "conversation-1", "studio", false],
      {},
      undefined,
    );
    const row = store().sessionCommands["move-gesture"];
    expect(row).toMatchObject({ move_id: "move-1", result: "recorded" });
    expect(awaitingResult(row)).toBe(false);
    expect(deviceMoveStatusOf(row, [], Date.now() + 3 * 60_000)).toEqual({
      phase: "restarting",
      stage: { label: "Moving session to studio…", tone: "active" },
      failure: null,
    });
  });

  it("is not waited on as a daemon result, nor is a cancel or a retry", () => {
    expect(
      awaitingResult({
        _id: "move",
        kind: "move",
        move_id: "move-1",
        executed_at: null,
      }),
    ).toBe(false);
    expect(
      awaitingResult({
        _id: "careful",
        kind: "careful-move",
        executed_at: null,
      }),
    ).toBe(false);
  });
});
