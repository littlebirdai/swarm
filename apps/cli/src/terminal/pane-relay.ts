import {
  PANE_INTERACTIVE_TTL_MS,
  PANE_LEASE_MS,
  hexToBytes,
} from "@codecast/daemon/terminalStream";
import {
  createRelayClient,
  TERMINAL_CAPABILITIES,
  type RelayClientOptions,
} from "@codecast/relay-client";
import {
  TERMINAL_MAX_PENDING_INPUTS,
  TerminalInputLedger,
  TerminalWatchLease,
} from "@codecast/relay-contract";
import type { PaneFrame, PaneRelay } from "./paneStream.js";

export type PaneGrantRequest = (
  signal: AbortSignal,
) => Promise<
  | { status: "ok"; url: string; token: string; hub: string }
  | { status: "denied" | "unavailable" | "unauthenticated" | "rate_limited" }
>;

export type PaneRelayOptions = {
  hub: string;
  requestGrant: PaneGrantRequest;
  WebSocket: RelayClientOptions["WebSocket"];
  now: () => number;
  setTimer: RelayClientOptions["setTimer"];
  random: () => number;
  log?: (message: string) => void;
};

export function connectPaneRelay(options: PaneRelayOptions): PaneRelay {
  const hub = { kind: "terminal", id: options.hub } as const;
  const lease = new TerminalWatchLease(
    options.now(),
    PANE_LEASE_MS,
    PANE_INTERACTIVE_TTL_MS,
  );
  const ledger = new TerminalInputLedger();
  const pending: number[][] = [];
  let frameSeq = 0;
  let overloaded = false;

  const client = createRelayClient({
    capabilities: [...TERMINAL_CAPABILITIES],
    WebSocket: options.WebSocket,
    now: options.now,
    setTimer: options.setTimer,
    random: options.random,
    async getToken(_hubs, signal) {
      const grant = await options.requestGrant(signal);
      if (
        grant.status === "denied" ||
        (grant.status === "ok" && grant.hub !== options.hub)
      )
        return {
          status: "denied",
          omitted: [
            { id: options.hub, kind: "terminal", reason: "inaccessible" },
          ],
        };
      if (grant.status !== "ok") return { status: grant.status };
      return { status: "ok", url: grant.url, token: grant.token, omitted: [] };
    },
  });

  const unsubscribe = client.subscribe(hub, (event) => {
    if (event.type !== "signal") return;
    const { signal } = event;
    if (signal.type === "terminal_watch") {
      lease.renew(options.now(), signal.interactive);
      return;
    }
    if (signal.type !== "terminal_input" || overloaded) return;
    if (pending.length >= TERMINAL_MAX_PENDING_INPUTS) {
      overloaded = true;
      pending.length = 0;
      options.log?.(
        "[PANE] the pane fell too far behind its keystrokes, stopping",
      );
      return;
    }
    if (!ledger.accept(signal.user_id, signal.stream_id, signal.input_seq))
      return;
    lease.renew(options.now(), true);
    const bytes = hexToBytes(signal.data);
    if (bytes?.length) pending.push(bytes);
  });

  return {
    publishFrame(frame: PaneFrame) {
      return (
        client.publish({
          v: 1,
          type: "terminal_frame",
          hub,
          frame_seq: ++frameSeq,
          ...frame,
        }) === true
      );
    },
    publishClipboard(text) {
      client.publish({ v: 1, type: "terminal_clipboard", hub, text });
    },
    takeInput() {
      return pending.splice(0);
    },
    watching: (now) => !overloaded && lease.live(now),
    interactive: (now) => lease.interactive(now),
    close() {
      unsubscribe();
      client.close();
    },
  };
}
