import type { Doc } from "../../_generated/dataModel";

type Move = NonNullable<Doc<"conversation_execution_heads">["device_move"]>;

export const MOVE_PROOF_WAIT_MS = 2 * 60_000;

export function moveSourceEnded(
  move: Pick<Move, "source_stopped_at" | "source_replacement_boot_id">,
) {
  return (
    move.source_stopped_at !== undefined ||
    move.source_replacement_boot_id !== undefined
  );
}

export function sourceMayKeepWorking(
  move: Pick<
    Move,
    | "forced"
    | "phase"
    | "recorded_at"
    | "source_epoch"
    | "source_stopped_at"
    | "source_replacement_boot_id"
  >,
  epoch: number,
  now: number,
) {
  return (
    move.forced === undefined &&
    !moveSourceEnded(move) &&
    move.phase === undefined &&
    move.source_epoch === epoch &&
    now < (move.recorded_at ?? 0) + MOVE_PROOF_WAIT_MS
  );
}
