import type { InboxStoreState } from "./inboxStore";
import { asyncAction } from "./mutativeMiddleware";
import { stampSessionCommand } from "./sessionCommandStamp";

export type ForcedMoveActions = {
  forceSessionMove: (
    requestId: string,
    conversationId: string,
    epoch: number,
    deviceId: string,
    label: string,
    acknowledged: true,
    retryFailedMove?: { move_id: string; revision: number },
  ) => Promise<string | undefined>;
  cancelSessionMove: (
    conversationId: string,
    moveId: string,
  ) => Promise<boolean | undefined>;
  chooseSessionMoveDestination: (
    conversationId: string,
    epoch: number,
    deviceId: string,
    failedMove: { move_id: string; revision: number },
  ) => Promise<string | undefined>;
};

export const forcedMoveActions = {
  forceSessionMove: asyncAction(function (
    this: InboxStoreState,
    requestId: string,
    conversationId: string,
    epoch: number,
    deviceId: string,
    label: string,
    _acknowledged: true,
    _retryFailedMove?: { move_id: string; revision: number },
  ) {
    stampSessionCommand(this, {
      _id: requestId,
      conversation_id: conversationId,
      kind: "force-move",
      command: "force_move",
      to_device_id: deviceId,
      to_label: label,
      source_epoch: epoch,
    });
  }),
  cancelSessionMove: asyncAction(function (
    this: InboxStoreState,
    conversationId: string,
    moveId: string,
  ) {
    const row = this.forcedMoveOptions[conversationId];
    if (row?.moveId !== moveId) return;
    row.status = null;
    delete row.moveId;
  }),
  chooseSessionMoveDestination: asyncAction(function (
    this: InboxStoreState,
    conversationId: string,
    _epoch: number,
    _deviceId: string,
    failedMove: { move_id: string; revision: number },
  ) {
    const row = this.forcedMoveOptions[conversationId];
    if (row?.failedMove?.move_id !== failedMove.move_id) return;
    row.status = "switching";
    row.failure = null;
    delete row.failedMove;
  }),
};
