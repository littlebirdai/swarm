import { expect, test } from "bun:test";
import type { Doc, Id } from "./_generated/dataModel";
import { deviceMoveStatus } from "./lib/edge/device-move-status.rules";

type Move = NonNullable<Doc<"conversation_execution_heads">["device_move"]>;

const base: Move = {
  move_id: "move-1",
  recorded_at: 1,
  source_epoch: 1,
  destination_device_id: "studio",
  destination_runner_id: "runner" as Id<"users">,
  next_epoch: 2,
  settlement_deadline: 1,
};
const driver = (step: NonNullable<Move["driver"]>["step"]) => ({
  revision: 0,
  step,
  retries: 0,
  moved: 0,
});
const copy = (copied: boolean) => ({
  command_id: "command" as Id<"daemon_commands">,
  requested_at: 2,
  ...(copied && { project_path: "/r", copied_at: 3 }),
});

const source = "laptop";
const status = (move: Move) => deviceMoveStatus(move, source);

test("a careful move reads as waiting for the turn, moving files, handing off, then resuming", () => {
  expect(status(base)).toBe("waiting_idle");
  const stopped = { ...base, source_stopped_at: 2 };
  expect(status({ ...stopped, driver: driver("prepare") })).toBe(
    "transferring",
  );
  expect(
    status({ ...stopped, driver: driver("prepare"), files: copy(false) }),
  ).toBe("transferring");
  expect(
    status({ ...stopped, driver: driver("retarget"), files: copy(true) }),
  ).toBe("switching");
  expect(status({ ...stopped, driver: driver("activate") })).toBe("resuming");
  expect(status({ ...stopped, driver: driver("failed") })).toBe("failed");
  expect(
    status({ ...base, forced: { by_user_id: "u" as Id<"users">, at: 1 } }),
  ).toBe("switching");
});

test("a move back to the source computer needs no copy, also while a replacement restores the queue", () => {
  const stopped = { ...base, source_stopped_at: 2 };
  expect(
    status({
      ...stopped,
      destination_device_id: source,
      driver: driver("prepare"),
    }),
  ).toBe("switching");
  const replacement = {
    ...stopped,
    phase: "aborting" as const,
    replacement: {
      destination_device_id: source,
      destination_runner_id: base.destination_runner_id,
      abandoned_move_id: "move-0",
    },
  };
  expect(status({ ...replacement, driver: driver("restore") })).toBe(
    "switching",
  );
  expect(status({ ...replacement, driver: driver("prepare") })).toBe(
    "switching",
  );
});
