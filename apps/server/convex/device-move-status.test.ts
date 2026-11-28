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

test("a careful move reads as waiting for the turn, moving files, then resuming", () => {
  expect(deviceMoveStatus(base)).toBe("waiting_idle");
  const stopped = { ...base, source_stopped_at: 2 };
  expect(deviceMoveStatus({ ...stopped, driver: driver("prepare") })).toBe(
    "switching",
  );
  expect(
    deviceMoveStatus({
      ...stopped,
      driver: driver("prepare"),
      files: copy(false),
    }),
  ).toBe("transferring");
  expect(
    deviceMoveStatus({
      ...stopped,
      driver: driver("retarget"),
      files: copy(true),
    }),
  ).toBe("switching");
  expect(deviceMoveStatus({ ...stopped, driver: driver("activate") })).toBe(
    "resuming",
  );
  expect(deviceMoveStatus({ ...stopped, driver: driver("failed") })).toBe(
    "failed",
  );
  expect(
    deviceMoveStatus({
      ...base,
      forced: { by_user_id: "u" as Id<"users">, at: 1 },
    }),
  ).toBe("switching");
  expect(deviceMoveStatus({ ...base, phase: "aborting" })).toBe("cancelled");
});
