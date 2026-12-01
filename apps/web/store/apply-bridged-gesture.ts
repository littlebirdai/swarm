import type { GestureMessage } from "./gestureBridge";
import { useInboxStore } from "./inboxStore";

export function applyBridgedGesture(msg: GestureMessage): void {
  if (msg.kind === "follow") {
    useInboxStore
      .getState()
      .setFollowLeader(msg.leaderId, { fromBridge: true });
    return;
  }
  useInboxStore.getState().applyGestureBridge(msg);
}
