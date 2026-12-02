import { describe, expect, test } from "bun:test";
import {
  PANE_INTERACTIVE_TTL_MS,
  PANE_LEASE_MS,
} from "@codecast/daemon/terminalStream";
import { TERMINAL_MAX_PENDING_INPUTS } from "@codecast/relay-contract";
import { connectPaneRelay, type PaneGrantRequest } from "./pane-relay.js";

const HUB = "pane_abc";

class Socket {
  static all: Socket[] = [];
  sent: any[] = [];
  closed = false;
  readonly listeners = new Map<string, ((event: any) => void)[]>();
  constructor(readonly url: string) {
    Socket.all.push(this);
  }
  addEventListener(type: string, handler: (event: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), handler]);
  }
  emit(type: string, event: any = {}) {
    for (const handler of this.listeners.get(type) ?? []) handler(event);
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.closed = true;
  }
  message(frame: object) {
    this.emit("message", { data: JSON.stringify(frame) });
  }
}

function setup(grant?: PaneGrantRequest) {
  Socket.all = [];
  let clock = 1_000;
  const timers: Array<{ at: number; run: () => void }> = [];
  const relay = connectPaneRelay({
    hub: HUB,
    requestGrant:
      grant ??
      (async () => ({
        status: "ok",
        url: "wss://relay.test/relay",
        token: "signed.token",
        hub: HUB,
      })),
    WebSocket: Socket,
    now: () => clock,
    setTimer(run, delay) {
      const timer = { at: clock + delay, run };
      timers.push(timer);
      return () => timers.splice(timers.indexOf(timer), 1);
    },
    random: () => 0,
  });
  return {
    relay,
    advance(ms: number) {
      clock += ms;
    },
    now: () => clock,
  };
}

async function open() {
  await Bun.sleep(0);
  const socket = Socket.all.at(-1)!;
  socket.emit("open");
  socket.message({
    type: "hello",
    status: "ok",
    version: 1,
    capabilities: ["terminal_frame", "terminal_watch", "terminal_input"],
    connection_id: "machine-connection",
    ttl_ms: 60_000,
  });
  socket.message({
    v: 1,
    type: "subscription",
    status: "subscribed",
    hub: { kind: "terminal", id: HUB },
  });
  return socket;
}

let seq = 0;
function signal(type: string, fields: object, connection = "viewer-1") {
  return {
    v: 1,
    type,
    hub: { kind: "terminal", id: HUB },
    connection_id: connection,
    seq: ++seq,
    ttl_ms: 10_000,
    user_id: "user-1",
    ...fields,
  };
}

describe("connectPaneRelay", () => {
  test("the lease starts live, lapses without watch signals, and a watch renews it", async () => {
    const h = setup();
    const socket = await open();
    expect(h.relay.watching(h.now())).toBe(true);
    expect(h.relay.interactive(h.now())).toBe(false);
    h.advance(PANE_LEASE_MS - 1);
    socket.message(
      signal("terminal_watch", { interactive: true, stream_id: "s1" }),
    );
    expect(h.relay.interactive(h.now())).toBe(true);
    h.advance(PANE_INTERACTIVE_TTL_MS);
    expect(h.relay.interactive(h.now())).toBe(false);
    expect(h.relay.watching(h.now())).toBe(true);
    h.advance(PANE_LEASE_MS);
    expect(h.relay.watching(h.now())).toBe(false);
    h.relay.close();
    expect(socket.closed).toBe(true);
  });

  test("keystrokes replayed after a viewer reconnects are typed once", async () => {
    const h = setup();
    const socket = await open();
    socket.message(
      signal("terminal_input", { stream_id: "s1", input_seq: 1, data: "61" }),
    );
    socket.message(
      signal(
        "terminal_input",
        { stream_id: "s1", input_seq: 1, data: "61" },
        "viewer-2",
      ),
    );
    socket.message(
      signal(
        "terminal_input",
        { stream_id: "s1", input_seq: 2, data: "6263" },
        "viewer-2",
      ),
    );
    expect(h.relay.takeInput()).toEqual([[0x61], [0x62, 0x63]]);
    expect(h.relay.takeInput()).toEqual([]);
  });

  test("a pane that stops reading its keystrokes stops instead of skipping some", async () => {
    const h = setup();
    const socket = await open();
    const send = (input_seq: number) =>
      socket.message(
        signal("terminal_input", { stream_id: "s1", input_seq, data: "61" }),
      );
    for (let seq = 1; seq <= TERMINAL_MAX_PENDING_INPUTS; seq++) send(seq);
    expect(h.relay.watching(h.now())).toBe(true);
    send(TERMINAL_MAX_PENDING_INPUTS + 1);
    send(TERMINAL_MAX_PENDING_INPUTS + 2);
    expect(h.relay.watching(h.now())).toBe(false);
    expect(h.relay.takeInput()).toEqual([]);
  });

  test("frames go out on the granted hub with a rising frame sequence", async () => {
    const h = setup();
    const socket = await open();
    const screen = { text: "$", cols: 80, rows: 24, cursor_x: 1, cursor_y: 0 };
    expect(h.relay.publishFrame({ screen, error: null })).toBe(true);
    expect(h.relay.publishFrame({ screen: null, error: "pane is gone" })).toBe(
      true,
    );
    const frames = socket.sent.filter(
      (frame) => frame.type === "terminal_frame",
    );
    expect(frames.map((frame) => [frame.hub.id, frame.frame_seq])).toEqual([
      [HUB, 1],
      [HUB, 2],
    ]);
  });

  test("a grant for a different pane is treated as a refusal", async () => {
    const h = setup(async () => ({
      status: "ok",
      url: "wss://relay.test/relay",
      token: "signed.token",
      hub: "pane_other",
    }));
    await Bun.sleep(0);
    expect(Socket.all).toEqual([]);
    expect(h.relay.publishFrame({ screen: null, error: "pane is gone" })).toBe(
      false,
    );
  });
});
