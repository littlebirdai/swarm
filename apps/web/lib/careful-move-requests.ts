import { useInboxStore } from "../store/inboxStore";
import { isParkedDispatchError } from "../store/mutativeMiddleware";
import {
  newRequestId,
  recordSessionCommandDispatchError,
  settleSessionCommand,
} from "./session-commands";

export const MOVE_NOT_CANCELLED =
  "The source already stopped, so the move goes on";

async function settle(requestId: string, request: Promise<unknown>) {
  try {
    const answer = await request;
    settleSessionCommand(
      requestId,
      answer === false
        ? { result: "refused", error: MOVE_NOT_CANCELLED }
        : { result: "requested" },
    );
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
