import { useCoarseNow } from "./useCoarseNow";
import { useForcedMoveOptions } from "./use-forced-move-options";
import type { RestartPhase, RestartStage } from "./useSessionRestart";
import { moveStatusDetail } from "../lib/migrationPlan";
import { useInboxStore } from "../store/inboxStore";

export type CarefulMoveStatus = {
  phase: RestartPhase;
  stage: RestartStage | null;
  failure: string | null;
  startedAt: number | null;
  restoredLabel: string | undefined;
  retry: () => void;
  cancel?: () => void;
};

export function useCarefulMoveStatus(
  conversationId: string | undefined,
): CarefulMoveStatus | null {
  const options = useForcedMoveOptions(conversationId ?? "");
  const status = options?.progress === null ? options.status : null;
  const now = useCoarseNow(status === "done" ? 1_000 : 60_000);
  if (!conversationId || !options || !status || status === "cancelled")
    return null;
  const dest = options.requestedDestination ?? "the other device";
  const settled = {
    stage: null,
    startedAt: null,
    retry: () => {},
  };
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
    const { failedMove, requestedDeviceId } = options;
    return {
      ...settled,
      phase: "failed",
      failure: `Move to ${dest} failed${options.failure ? ` · ${options.failure}` : ""}`,
      restoredLabel: undefined,
      retry: () => {
        if (!failedMove || !requestedDeviceId) return;
        void useInboxStore
          .getState()
          .chooseSessionMoveDestination(
            conversationId,
            options.epoch,
            requestedDeviceId,
            failedMove,
          )
          .catch(() => {});
      },
    };
  }
  const { moveId } = options;
  const detail = moveStatusDetail(
    status,
    { dest, from: options.sourceLabel, executor: options.sourceLabel },
    false,
  );
  return {
    ...settled,
    phase: "restarting",
    stage: { label: `Moving to ${dest} · ${detail}`, tone: "active" },
    failure: null,
    restoredLabel: undefined,
    cancel:
      status === "waiting_idle" && moveId
        ? () =>
            void useInboxStore
              .getState()
              .cancelSessionMove(conversationId, moveId)
              .catch(() => {})
        : undefined,
  };
}
