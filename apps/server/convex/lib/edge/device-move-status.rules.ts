import type { Doc } from "../../_generated/dataModel";
import type { MigrationStatus } from "../sessionMigrationPlan";
import { moveSourceEnded } from "./device-move-proof.rules";

type Move = NonNullable<Doc<"conversation_execution_heads">["device_move"]>;

export function deviceMoveStatus(move: Move): MigrationStatus {
  if (move.driver?.step === "failed") return "failed";
  if (move.phase === "aborting" && !move.replacement) return "cancelled";
  if (move.forced === undefined && !moveSourceEnded(move))
    return "waiting_idle";
  if (move.files && move.files.project_path === undefined)
    return "transferring";
  if (move.driver?.step === "activate") return "resuming";
  return "switching";
}
