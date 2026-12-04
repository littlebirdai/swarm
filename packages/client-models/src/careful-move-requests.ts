import { useInboxStore } from "@codecast/client-store/inbox-store";
import { isParkedDispatchError } from "@codecast/client-store/mutative-middleware";
import {
  CLIENT_SERVER_SKEW_MS,
  DISPATCH_REFUSED,
  newRequestId,
  recordSessionCommandDispatchError,
  type MoveEcho,
  type SessionCommandRow,
  settleSessionCommand,
} from "./session-commands";

export function carefulMoveSpeaks(
  careful: { phase: string; deviceId?: string; doneAt?: number } | null,
  gesture: SessionCommandRow | undefined,
  echo: MoveEcho,
): boolean {
  if (!careful) return false;
  if (echo) return echo !== "pending";
  if (careful.phase !== "restored" || !gesture || gesture.confirmed_at)
    return true;
  const doneAt = careful.doneAt ?? 0;
  return gesture.result === DISPATCH_REFUSED
    ? doneAt >= gesture.requested_at
    : careful.deviceId === gesture.to_device_id &&
        doneAt >= gesture.requested_at - CLIENT_SERVER_SKEW_MS;
}

export function settleMoveGesture(
  gesture: SessionCommandRow,
  echo: MoveEcho,
  carefulSpeaks: boolean,
  carefulPhase: string | undefined,
): boolean {
  const store = useInboxStore.getState();
  if (echo === "pending") return true;
  if (echo) {
    if (echo === "echoed" && carefulPhase === "restored")
      store.confirmSessionCommand(gesture._id);
    else store.dismissSessionCommand(gesture._id);
    return true;
  }
  if (!carefulSpeaks) return false;
  const refused = gesture.result === DISPATCH_REFUSED;
  if (carefulPhase === "restored" && !refused)
    store.confirmSessionCommand(gesture._id);
  else if (carefulPhase === "restored" || !refused)
    store.dismissSessionCommand(gesture._id);
  return true;
}

export const MOVE_NOT_CANCELLED =
  "The source already stopped, so the move goes on";

export function recordCarefulMoveGesture(requestId: string, answer: unknown) {
  const moveId =
    answer && typeof answer === "object" && "move_id" in answer
      ? answer.move_id
      : undefined;
  const commandId =
    answer && typeof answer === "object" && "command_id" in answer
      ? answer.command_id
      : undefined;
  const store = useInboxStore.getState();
  const row = store.sessionCommands[requestId];
  if (
    typeof moveId !== "string" ||
    commandId != null ||
    !row ||
    row.executed_at
  )
    return;
  store.syncRecord("sessionCommands", requestId, {
    ...row,
    move_id: moveId,
    result: "recorded",
    executed_at: Date.now(),
  });
}

export function settleCarefulMoveRequest(requestId: string, answer: unknown) {
  settleSessionCommand(
    requestId,
    answer === false
      ? { result: "refused", error: MOVE_NOT_CANCELLED }
      : { result: "requested" },
  );
}

async function settle(requestId: string, request: Promise<unknown>) {
  try {
    settleCarefulMoveRequest(requestId, await request);
  } catch (error) {
    if (!isParkedDispatchError(error))
      recordSessionCommandDispatchError(requestId, error);
  }
}

export function requestCarefulMoveCancel(
  conversationId: string,
  moveId: string,
) {
  const requestId = newRequestId();
  return settle(
    requestId,
    useInboxStore
      .getState()
      .cancelSessionMove(requestId, conversationId, moveId),
  );
}

export function requestCarefulMoveRetry(
  conversationId: string,
  epoch: number,
  deviceId: string,
  failedMove: { move_id: string; revision: number },
) {
  const requestId = newRequestId();
  return settle(
    requestId,
    useInboxStore
      .getState()
      .chooseSessionMoveDestination(
        requestId,
        conversationId,
        epoch,
        deviceId,
        failedMove,
      ),
  );
}
