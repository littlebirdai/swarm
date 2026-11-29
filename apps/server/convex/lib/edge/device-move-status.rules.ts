import type { Doc } from "../../_generated/dataModel";
import type { MigrationStatus } from "../sessionMigrationPlan";
import { moveNeedsFiles } from "./device-move-files.state";
import { moveSourceEnded } from "./device-move-proof.rules";

type Move = NonNullable<Doc<"conversation_execution_heads">["device_move"]>;

export function deviceMoveStatus(
  move: Move,
  sourceDeviceId: string,
): MigrationStatus {
  if (move.driver?.step === "failed") return "failed";
  if (move.forced === undefined && !moveSourceEnded(move))
    return "waiting_idle";
  if (move.driver?.step === "activate") return "resuming";
  if (!move.files?.project_path && moveNeedsFiles(move, sourceDeviceId))
    return "transferring";
  return "switching";
}
