import { recoveringWebSocket } from "./index";

export const socketStats = {
  lastConnectAt: 0,
  opens: 0,
  lastOpenAt: 0,
  lastMessageAt: 0,
  messagesIn: 0,
  heldMutations: 0,
  activeMutations: 0,
};

export function countingWebSocket(): typeof WebSocket | undefined {
  const Base = recoveringWebSocket();
  if (!Base) return undefined;
  return class extends Base {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      socketStats.lastConnectAt = Date.now();
      this.addEventListener(
        "open",
        () => {
          socketStats.opens++;
          socketStats.lastOpenAt = Date.now();
        },
        { once: true },
      );
      this.addEventListener("message", () => {
        socketStats.lastMessageAt = Date.now();
        socketStats.messagesIn++;
        this.countMutations();
      });
      this.addEventListener("close", () => this.countMutations());
    }

    override send(data: Parameters<WebSocket["send"]>[0]) {
      super.send(data);
      this.countMutations();
    }

    private countMutations() {
      const self = this as unknown as {
        pendingMutations?: Map<number, string>;
        activeMutations?: Set<number>;
      };
      socketStats.heldMutations = self.pendingMutations?.size ?? 0;
      socketStats.activeMutations = self.activeMutations?.size ?? 0;
    }
  };
}
