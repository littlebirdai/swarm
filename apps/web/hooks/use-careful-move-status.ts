import { useCoarseNow } from "./useCoarseNow";
import {
  type MoveOptions,
  useForcedMoveOptions,
} from "./use-forced-move-options";
import type { RestartPhase, RestartStage } from "./useSessionRestart";
import {
  requestCarefulMoveCancel,
  requestCarefulMoveRetry,
} from "../lib/careful-move-requests";
import { moveStatusDetail } from "../lib/migrationPlan";
import {
  latestSessionCommand,
  type SessionCommandRow,
} from "../lib/session-commands";
import { useInboxStore } from "../store/inboxStore";

export type CarefulMoveStatus = {
  phase: RestartPhase;
  stage: RestartStage | null;
  failure: string | null;
  startedAt: number | null;
  restoredLabel: string | undefined;
  retry: () => void;
  cancel?: () => void;
  deviceId: string | undefined;
  doneAt: number | undefined;
};

export function useCarefulMoveStatus(conversationId: string | undefined): {
  careful: CarefulMoveStatus | null;
  echoedMoveId: string | undefined;
  loaded: boolean;
} {
  const { options, loaded } = useForcedMoveOptions(conversationId ?? "");
  const request = useInboxStore((s) =>
    conversationId
      ? latestSessionCommand(
          s.sessionCommands,
          (row) =>
            row.kind === "careful-move" &&
            row.conversation_id === conversationId,
        )
      : undefined,
  );
  const normal =
    options?.progress === null ||
    (options?.progress === "failed" && options.moveId !== undefined);
  const status = normal ? options.status : null;
  const now = useCoarseNow(status === "done" ? 1_000 : 60_000);
  return {
    careful: carefulMoveStatus(conversationId, options, status, request, now),
    echoedMoveId: options?.moveId,
    loaded,
  };
}

function carefulMoveStatus(
  conversationId: string | undefined,
  options: MoveOptions | undefined,
  status: MoveOptions["status"],
  request: SessionCommandRow | undefined,
  now: number,
): CarefulMoveStatus | null {
  if (!conversationId || !options || !status || status === "cancelled")
    return null;
  const dest = options.requestedDestination ?? "the other device";
  const { failedMove, moveId, requestedDeviceId } = options;
  const answered = request && request.executed_at !== null;
  const refusal =
    answered && request.result !== "requested"
      ? (request.error ?? "The server refused it")
      : null;
  const settled = {
    stage: null,
    startedAt: null,
    retry: () => {},
    deviceId: requestedDeviceId,
    doneAt: options.doneAt,
  };
  const moving = (detail: string, tone: RestartStage["tone"] = "active") => ({
    ...settled,
    phase: "restarting" as const,
    stage: { label: `Moving to ${dest} · ${detail}`, tone },
    failure: null,
    restoredLabel: undefined,
  });
  if (status === "done")
    return options.doneUntil !== undefined && now < options.doneUntil
      ? {
          ...settled,
          phase: "restored",
          failure: null,
          restoredLabel: `Now running on ${dest}`,
        }
      : null;
  if (status === "failed") {
    const retrying =
      request?.op === "retry" &&
      request.move_id === failedMove?.move_id &&
      request.revision === failedMove?.revision;
    if (retrying && !refusal) return moving("trying again");
    const reason = [options.failure, retrying ? refusal : null]
      .filter(Boolean)
      .join(" · ");
    return {
      ...settled,
      phase: "failed",
      failure: `Move to ${dest} failed${reason ? ` · ${reason}` : ""}`,
      restoredLabel: undefined,
      retry: () => {
        if (!failedMove || !requestedDeviceId) return;
        void requestCarefulMoveRetry(
          conversationId,
          options.epoch,
          requestedDeviceId,
          failedMove,
        );
      },
    };
  }
  const cancelling = request?.op === "cancel" && request.move_id === moveId;
  if (cancelling && !refusal && status === "waiting_idle") return null;
  const detail = moveStatusDetail(
    status,
    { dest, from: options.sourceLabel, executor: options.sourceLabel },
    false,
  );
  return {
    ...moving(
      cancelling && refusal ? `${detail} · ${refusal}` : detail,
      cancelling && refusal ? "warn" : "active",
    ),
    cancel:
      status === "waiting_idle" && moveId && !cancelling
        ? () => void requestCarefulMoveCancel(conversationId, moveId)
        : undefined,
  };
}
