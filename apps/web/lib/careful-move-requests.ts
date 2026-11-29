import { useInboxStore } from "../store/inboxStore";
import { isParkedDispatchError } from "../store/mutativeMiddleware";
import {
  newRequestId,
  recordSessionCommandDispatchError,
  settleSessionCommand,
} from "./session-commands";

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
