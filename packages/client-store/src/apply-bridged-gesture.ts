import type { GestureMessage } from "./gesture-bridge";
import { useInboxStore } from "./inbox-store";

export function applyBridgedGesture(msg: GestureMessage): void {
  if (msg.kind === "follow") {
    useInboxStore
      .getState()
      .setFollowLeader(msg.leaderId, { fromBridge: true });
    return;
  }
  useInboxStore.getState().applyGestureBridge(msg);
}
